import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ClaudeProviderCapabilities } from "./Adapters/ClaudeAdapter.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";
import {
  makeRun,
  makeThread,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { limitRecoveryCommand } from "./usageLimitRecovery.ts";

it.effect("idle sweeps skip SQL until the next wake time or a relevant event", () =>
  Effect.gen(function* () {
    const startMs = Date.parse("2026-07-01T09:00:00.000Z");
    yield* TestClock.setTime(startMs);
    const startAt = DateTime.makeUnsafe(startMs);
    const queries = yield* Queue.unbounded<number>();
    const settings = {
      autoResumeLimitedThreads: true,
      snoozeLimitedThreads: false,
    };

    const databaseLayer = SqlitePersistence.layerMemory;
    const baseRuntime = ProviderReplayHarness.layerWithRegistry(
      { name: "usage-limit-recovery-worker" },
      ProviderAdapterRegistry.layerFromAdapters([]),
      { databaseLayer, runEffectWorker: false, settings },
    );
    const observedProjectionStore = Layer.effect(
      ProjectionStore.ProjectionStoreV2,
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        return ProjectionStore.ProjectionStoreV2.of({
          ...store,
          getLimitRecoveryCandidates: (now) =>
            Clock.currentTimeMillis.pipe(
              Effect.flatMap((nowMs) => Queue.offer(queries, nowMs - startMs)),
              Effect.andThen(store.getLimitRecoveryCandidates(now)),
            ),
        });
      }),
    ).pipe(Layer.provide(baseRuntime));

    const workerDeps = Layer.mergeAll(
      baseRuntime,
      observedProjectionStore,
      Scheduler.layer,
      ServerSettings.layerTest(settings),
    );

    const threadId = ThreadId.make("thread:limit-recovery-idle-sweep");
    const armedRunId = RunId.make("run:limit-recovery-armed");
    const failedRunId = RunId.make("run:limit-recovery-failed");

    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      // Seed one armed thread whose resetAt is 60s ahead so SQLite reports a 60s wake time.
      const thread = makeThread(threadId, startAt, {
        limitRecovery: {
          runId: armedRunId,
          resetAt: DateTime.formatIso(DateTime.makeUnsafe(startMs + 60_000)),
          autoResume: true,
        },
      });
      yield* sink.write({
        events: [
          threadCreatedEvent("event:limit-sweep:thread", thread, startAt),
          runEvent(
            "event:limit-sweep:armed-run",
            "run.created",
            makeRun(threadId, armedRunId, startAt, {
              status: "completed",
              completedAt: startAt,
            }),
            startAt,
          ),
        ],
      });

      yield* Layer.build(UsageLimitRecoveryWorker.layer);

      assert.equal(yield* Queue.take(queries), 0);
      // Eleven idle ticks before the recorded wake time, then the wake tick itself.
      yield* TestClock.adjust("60 seconds");
      assert.equal(yield* Queue.take(queries), 60_000);

      const streamingEvent: OrchestrationV2DomainEvent = turnItemUpdatedEvent(
        "event:limit-sweep:assistant-delta",
        {
          id: TurnItemId.make("item:limit-sweep:assistant"),
          threadId,
          runId: armedRunId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "running",
          title: null,
          startedAt: DateTime.makeUnsafe(startMs + 60_000),
          completedAt: null,
          updatedAt: DateTime.makeUnsafe(startMs + 60_000),
          type: "assistant_message",
          messageId: MessageId.make("message:limit-sweep:assistant"),
          text: "working",
          streaming: true,
        },
        DateTime.makeUnsafe(startMs + 60_000),
      );
      yield* sink.write({ events: [streamingEvent] });
      yield* TestClock.adjust("30 seconds");

      const failedAt = DateTime.makeUnsafe(startMs + 90_000);
      yield* sink.write({
        events: [
          runEvent(
            "event:limit-sweep:failed-run",
            "run.updated",
            makeRun(threadId, failedRunId, failedAt, {
              ordinal: 2,
              status: "failed",
              completedAt: failedAt,
            }),
            failedAt,
          ),
        ],
      });
      yield* TestClock.adjust("5 seconds");
      // A streaming item does not wake the worker; the failed run does on the 95s tick.
      assert.equal(yield* Queue.take(queries), 95_000);
    }).pipe(Effect.provide(workerDeps));
  }),
);

const HOUR_MS = 60 * 60 * 1000;
const nowMs = Date.parse("2026-10-19T12:00:00.000Z");

const failedThread = (failedAgoMs: number, resetAgoMs: number) => {
  const failedAt = DateTime.makeUnsafe(nowMs - failedAgoMs);
  const candidate: ProjectionStore.ProjectionLimitRecoveryCandidate = {
    id: ThreadId.make("thread:limited"),
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    status: "failed",
    lastErrorClass: "usage_limit",
    usageLimitResetAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - resetAgoMs)),
    latestRunId: RunId.make("run:limited"),
    latestRunCompletedAt: failedAt,
    updatedAt: failedAt,
    archivedAt: null,
    settledOverride: null,
    pendingRuntimeRequest: null,
    limitRecovery: null,
    snoozedUntil: null,
  };
  return candidate;
};

describe("limitRecoveryCommand arming", () => {
  it("does not freshly arm a failure whose reset passed days ago", () => {
    const thread = failedThread(5 * 24 * HOUR_MS, 4 * 24 * HOUR_MS);
    assert.isNull(limitRecoveryCommand(thread, true, nowMs));
    assert.isNull(limitRecoveryCommand(thread, true, nowMs, true));
  });

  it("still arms a failure whose reset only just passed", () => {
    const thread = failedThread(6 * HOUR_MS, HOUR_MS);
    const arm = limitRecoveryCommand(thread, true, nowMs);
    assert.equal(arm?.type, "thread.metadata.update");
  });

  it.effect.each([
    { cancel: "after its limit", cancelStatus: "failed", resumed: false },
    { cancel: "as its limit lands", cancelStatus: "cancel_requested", resumed: false },
    { cancel: "never", cancelStatus: null, resumed: true },
  ] as const)(
    "a delegated child whose task is cancelled $cancel resumes at the reset: $resumed",
    ({ cancel, cancelStatus, resumed }) =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("claudeAgent");
        const instanceId = ProviderInstanceId.make("claudeAgent");
        const modelSelection = { instanceId, model: "claude-test" };
        const cwd = yield* checkpointWorkspace("task-cancel-usage-limit");
        let limitInFlight: Effect.Effect<void> = Effect.void;
        const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId,
          driver,
          model: modelSelection.model,
          cwd,
          capabilities: ClaudeProviderCapabilities,
          turns,
          onInterrupt: () => Effect.suspend(() => limitInFlight),
        });
        const sweeps = new Map<string, Effect.Effect<void>>();
        const base = McpToolkitSupport.makeMcpTestBaseLayer({
          prefix: "t3-task-cancel-usage-limit-",
          name: "task-cancel-usage-limit",
          adapterRegistry: ProviderAdapterRegistry.layerSingle(adapter),
          settings: { autoResumeLimitedThreads: true },
          environmentDescriptor: descriptorOf(
            EnvironmentId.make("environment:task-cancel-limit"),
            "Task Cancel Limit",
          ),
        });
        const layerTest = Layer.merge(
          OrchestratorMcpService.layer,
          UsageLimitRecoveryWorker.layer.pipe(
            Layer.provide(
              Layer.succeed(Scheduler.Scheduler, {
                register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
                  Effect.gen(function* () {
                    const context = yield* Effect.context<R>();
                    sweeps.set(name, work.pipe(Effect.provideContext(context), Effect.orDie));
                  }),
              }),
            ),
          ),
        ).pipe(Layer.provideMerge(base));

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const parentThreadId = ThreadId.make("thread:task-cancel-limit-parent");
          // Read the cursor before forking: `streamDomainEvents` reads it only once the fiber
          // runs, so an event committed in between would be missed and the join would hang.
          const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
            eventSink
              .latestSequence()
              .pipe(
                Effect.flatMap((afterSequence) =>
                  orchestrator
                    .streamDomainEventsFrom(afterSequence)
                    .pipe(
                      Stream.filter(predicate),
                      Stream.take(1),
                      Stream.runDrain,
                      Effect.forkScoped,
                    ),
                ),
              );
          const turnRunning = () =>
            watch(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            );
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-parent"),
            threadId: parentThreadId,
            projectId: ProjectId.make("project:task-cancel-limit"),
            title: "Parent",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          const parentRunning = yield* turnRunning();
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("start-parent"),
            threadId: parentThreadId,
            messageId: MessageId.make("message:start-parent"),
            text: "Delegate a review",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(parentRunning);
          const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
          const childRunning = yield* turnRunning();
          const delegation = {
            type: "delegated_task.request",
            commandId: CommandId.make("delegate"),
            parentThreadId,
            parentRunId: parentRun.id,
            parentNodeId: parentRun.rootNodeId!,
            task: "Review the change",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            completionWake: "always",
            createdBy: "agent",
            creationSource: "mcp",
          } as const;
          yield* orchestrator.dispatch(delegation);
          yield* worker.drain();
          yield* Fiber.join(childRunning);
          const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
          const childThreadId = task.childThreadId!;
          const child = turns.find((entry) => entry.turn.threadId === childThreadId)!;
          const childTurn = (yield* orchestrator.getThreadProjection(childThreadId))
            .providerTurns[0]!;
          const sweep = Effect.andThen(
            Effect.suspend(() => sweeps.get("usage-limit-recovery")!),
            worker.drain(),
          );
          const scope: McpInvocationScope = {
            environmentId: EnvironmentId.make("environment:task-cancel-limit"),
            requestNamespace: "provider-session:task-cancel-limit",
            thread: {
              threadId: parentThreadId,
              providerSessionId: "provider-session:task-cancel-limit",
              providerInstanceId: instanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
          };
          const cancelTask = Effect.gen(function* () {
            const result = yield* service.cancelTask(scope, {
              taskId: task.id,
              clientRequestId: "cancel-task",
            });
            yield* worker.drain();
            return result.status;
          });
          const now = yield* DateTime.now;
          const childFailed = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === child.turn.runId &&
              event.payload.status === "failed",
          );
          const hitLimit = Effect.forEach(
            [
              {
                type: "provider_turn.updated",
                driver,
                providerTurn: { ...childTurn, status: "failed", completedAt: now },
              },
              {
                type: "turn.terminal",
                driver,
                providerThreadId: childTurn.providerThreadId,
                providerTurnId: childTurn.id,
                runOrdinal: child.turn.runOrdinal,
                failureItemOrdinal: 1,
                status: "failed",
                failure: {
                  class: "usage_limit",
                  message: "Claude usage limit reached.",
                  code: null,
                  retryable: null,
                  resetAt: DateTime.formatIso(DateTime.add(now, { minutes: 1 })),
                },
                threadDisposition: "reusable",
              },
            ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
            (event) => Queue.offer(child.events, event),
            { discard: true },
          );
          let cancelled: string | null = null;
          if (cancel === "as its limit lands") {
            limitInFlight = hitLimit;
            cancelled = yield* cancelTask;
          } else {
            yield* hitLimit;
          }
          yield* Fiber.join(childFailed);
          yield* worker.drain();
          yield* sweep;
          if (cancel === "after its limit") cancelled = yield* cancelTask;
          if (cancel === "never") {
            const sibling = { ...delegation, commandId: CommandId.make("waiting-sibling") };
            yield* orchestrator.dispatch(sibling);
            const siblings = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents;
            const parked = yield* Deferred.make<void>();
            const start = yield* worker
              .runOnce({
                launchSlot: { capacity: 1, release: Deferred.succeed(parked, undefined) },
              })
              .pipe(Effect.forkScoped);
            yield* Deferred.await(parked);
            yield* TestClock.adjust("59 seconds");
            yield* orchestrator.dispatch(sibling);
            assert.deepEqual(
              (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.map(
                (item) => item.id,
              ),
              siblings.map((item) => item.id),
            );
            assert.lengthOf(turns, 2);
            yield* service.cancelTask(scope, {
              taskId: siblings.find((item) => item.id !== task.id)!.id,
              clientRequestId: "cancel-waiting",
            });
            yield* Fiber.join(start);
            yield* TestClock.adjust("1 second");
            assert.lengthOf(turns, 2);
          }
          assert.equal(cancelled, cancelStatus);
          if (cancel !== "never") yield* TestClock.adjust("1 minute");
          yield* sweep;
          const childAfter = yield* orchestrator.getThreadProjection(childThreadId);
          assert.deepEqual(
            childAfter.messages.flatMap((message) =>
              message.role === "user" ? [message.text] : [],
            ),
            resumed ? ["Review the change", "Continue where you left off."] : ["Review the change"],
          );
        }).pipe(Effect.provide(layerTest));
      }),
  );
});

describe("usage failover", () => {
  it.effect.each([
    { trigger: "proactive", reset: "ahead", waitHours: 0, expected: "usage" },
    // Switching back by hand holds until the window resets, however full the account is.
    { trigger: "switch back", reset: "ahead", waitHours: 0, expected: "held" },
    { trigger: "usage limit", reset: "ahead", waitHours: 0, expected: "usage_limit" },
    { trigger: "usage limit", reset: "unknown", waitHours: 0, expected: "usage_limit" },
    // An overdue auto-resume, as after a restart, resumes on the account that already reset.
    { trigger: "usage limit", reset: "ahead", waitHours: 2, expected: "resumed" },
    // Turning failover on never revives a limit left alone for a day.
    { trigger: "usage limit", reset: "unknown", waitHours: 25, expected: "stays" },
    // The second limit skips the first account, still limited, for the one left.
    { trigger: "two limits", reset: "ahead", waitHours: 0, expected: "chained" },
    // A run that got through after the other account's limit clears it, even once it is no longer recent.
    { trigger: "cleared limit", reset: "ahead", waitHours: 0, expected: "usage_limit" },
  ] as const)(
    "$trigger with $reset reset after $waitHours h: $expected",
    ({ trigger, reset, waitHours, expected }) =>
      Effect.gen(function* () {
        const name = `${trigger}-${reset}-${waitHours}`.replace(" ", "-");
        const driver = ProviderDriverKind.make("claudeAgent");
        const personal = ProviderInstanceId.make("claudeAgent");
        const work = ProviderInstanceId.make("claude_work");
        const spare = ProviderInstanceId.make("claude_spare");
        const limits =
          trigger === "two limits" || trigger === "cleared limit"
            ? 2
            : trigger === "usage limit"
              ? 1
              : 0;
        const model = "claude-test";
        const cwd = yield* checkpointWorkspace(`usage-failover-${name}`);
        const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const adapter = (instanceId: ProviderInstanceId) =>
          McpToolkitSupport.makeScriptedProviderAdapter({
            instanceId,
            driver,
            model,
            cwd,
            capabilities: ClaudeProviderCapabilities,
            turns,
          });
        const now = yield* DateTime.now;
        const resetsAt = DateTime.formatIso(DateTime.add(now, { hours: 1 }));
        let limitResetsAt = resetsAt;
        const account = (instanceId: ProviderInstanceId, usedPercent: number): ServerProvider => ({
          instanceId,
          driver,
          enabled: true,
          installed: true,
          version: "test",
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: DateTime.formatIso(now),
          models: [{ slug: model, name: model, isCustom: false, capabilities: null }],
          slashCommands: [],
          skills: [],
          usageLimits: {
            checkedAt: DateTime.formatIso(now),
            windows: [
              { id: "five_hour", kind: "session", label: "Session", usedPercent, resetsAt },
            ],
          },
        });
        const sweeps = new Map<string, Effect.Effect<void>>();
        const registry = ProviderRegistryMock.layer([
          account(personal, limits > 0 ? 10 : 95),
          account(work, 0),
          ...(trigger === "two limits" ? [account(spare, 0)] : []),
        ]);
        const base = McpToolkitSupport.makeMcpTestBaseLayer({
          providerRegistry: registry,
          prefix: "t3-usage-failover-",
          name: "usage-failover",
          adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([
            adapter(personal),
            adapter(work),
            adapter(spare),
          ]),
          settings: {
            usageFailover: { enabled: true, thresholdPercent: 90, instanceOrder: [] },
            autoResumeLimitedThreads: true,
            providerInstances: {
              [work]: { driver, enabled: true, config: {} },
              [spare]: { driver, enabled: true, config: {} },
            },
          },
        });
        const layerTest = UsageLimitRecoveryWorker.layer.pipe(
          Layer.provide(
            Layer.succeed(Scheduler.Scheduler, {
              register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
                Effect.gen(function* () {
                  const context = yield* Effect.context<R>();
                  sweeps.set(name, work.pipe(Effect.provideContext(context), Effect.orDie));
                }),
            }),
          ),
          Layer.provideMerge(base),
          // Also outermost, as the server provides it, so the orchestrator built inside reads it.
          Layer.provide(registry),
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const threadId = ThreadId.make(`thread:usage-failover-${name}`);
          const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
            eventSink
              .latestSequence()
              .pipe(
                Effect.flatMap((afterSequence) =>
                  orchestrator
                    .streamDomainEventsFrom(afterSequence)
                    .pipe(
                      Stream.filter(predicate),
                      Stream.take(1),
                      Stream.runDrain,
                      Effect.forkScoped,
                    ),
                ),
              );
          const send = (text: string) =>
            Effect.gen(function* () {
              const running = yield* watch(
                (event) =>
                  event.type === "provider-turn.updated" && event.payload.status === "running",
              );
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make(`send:${text}`),
                threadId,
                messageId: MessageId.make(`message:${text}`),
                text,
                attachments: [],
                dispatchMode: { type: "start_immediately" },
                createdBy: "user",
                creationSource: "web",
              });
              yield* worker.drain();
              yield* Fiber.join(running);
            });
          const endTurn = (resetAt: string | null | undefined) =>
            Effect.gen(function* () {
              const current = turns.at(-1)!;
              const providerTurn = (yield* orchestrator.getThreadProjection(
                threadId,
              )).providerTurns.find((turn) => turn.runAttemptId === current.turn.attemptId)!;
              const status = resetAt === undefined ? "completed" : "failed";
              const ended = yield* watch(
                (event) =>
                  event.type === "run.updated" &&
                  event.payload.id === current.turn.runId &&
                  event.payload.status === status,
              );
              yield* Effect.forEach(
                [
                  {
                    type: "provider_turn.updated",
                    driver,
                    providerTurn: { ...providerTurn, status, completedAt: yield* DateTime.now },
                  },
                  {
                    type: "turn.terminal",
                    driver,
                    providerThreadId: providerTurn.providerThreadId,
                    providerTurnId: providerTurn.id,
                    runOrdinal: current.turn.runOrdinal,
                    ...(resetAt === undefined
                      ? { status: "completed", failure: null }
                      : {
                          failureItemOrdinal: 1,
                          status: "failed",
                          failure: {
                            class: "usage_limit",
                            message: "Claude usage limit reached.",
                            code: null,
                            retryable: null,
                            resetAt,
                          },
                        }),
                    threadDisposition: "reusable",
                  },
                ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
                (event) => Queue.offer(current.events, event),
                { discard: true },
              );
              yield* Fiber.join(ended);
              yield* worker.drain();
            });
          // The first sweep may only arm the recovery; the second resumes it.
          const sweep = Effect.gen(function* () {
            for (let pass = 0; pass < 2; pass++) {
              yield* sweeps.get("usage-limit-recovery")!;
              yield* worker.drain();
            }
          });
          const switchTo = (instanceId: ProviderInstanceId, commandId: string) =>
            orchestrator.dispatch({
              type: "thread.model-selection.set",
              commandId: CommandId.make(commandId),
              threadId,
              modelSelection: { instanceId, model },
            });

          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-failover"),
            threadId,
            projectId: ProjectId.make("project:usage-failover"),
            title: "Failover",
            modelSelection: { instanceId: personal, model },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          yield* send("Do the work");

          if (trigger === "switch back") {
            yield* endTurn(undefined);
            yield* switchTo(personal, "switch-back");
            yield* send("Keep going here");
          }
          if (trigger === "cleared limit") {
            // Personal fails over to work, work hits its own limit, then gets through on a retry.
            yield* endTurn(resetsAt);
            const failedOver = yield* watch(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            );
            yield* sweep;
            yield* Fiber.join(failedOver);
            yield* endTurn(DateTime.formatIso(DateTime.add(now, { hours: 3 })));
            yield* sweep;
            yield* send("Retry");
            yield* endTurn(undefined);
            // Once personal resets, a completed run there leaves work's retry out of the recent runs.
            yield* TestClock.adjust("2 hours");
            limitResetsAt = DateTime.formatIso(DateTime.add(now, { hours: 4 }));
            yield* switchTo(personal, "back-to-personal");
            yield* send("Back here");
            yield* endTurn(undefined);
            yield* send("Again");
          }
          for (let limit = 0; limit < limits; limit++) {
            if (trigger === "cleared limit" && limit === 0) continue;
            yield* endTurn(reset === "ahead" ? limitResetsAt : null);
            yield* TestClock.adjust(`${waitHours} hours`);
            const continued =
              limit + 1 < limits
                ? yield* watch(
                    (event) =>
                      event.type === "provider-turn.updated" && event.payload.status === "running",
                  )
                : undefined;
            yield* sweep;
            if (continued !== undefined) yield* Fiber.join(continued);
          }

          const projection = yield* orchestrator.getThreadProjection(threadId);
          const latest = projection.runs.at(-1)!;
          const movedTo =
            expected === "chained"
              ? spare
              : expected === "usage" || expected === "usage_limit"
                ? work
                : personal;
          // A refused attempt would have left its command receipt behind.
          const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
          assert.isTrue(
            Option.isNone(
              yield* receipts.getByCommandId(
                CommandId.make(`limit-failover:${threadId}:${projection.runs.at(-1)!.id}:${work}`),
              ),
            ),
          );
          assert.equal(projection.thread.providerInstanceId, movedTo);
          assert.equal(latest.providerInstanceId, movedTo);
          assert.equal(turns.at(-1)?.turn.providerThread.providerInstanceId, movedTo);
          assert.deepEqual(
            latest.providerSwitchReason,
            expected === "usage"
              ? {
                  type: "usage",
                  fromInstanceId: personal,
                  windowKind: "session",
                  usedPercent: 95,
                  resetsAt,
                }
              : expected === "usage_limit" || expected === "chained"
                ? {
                    type: "usage_limit",
                    fromInstanceId: expected === "chained" ? work : personal,
                    ...(reset === "ahead" ? { resetsAt: limitResetsAt } : {}),
                  }
                : undefined,
          );
          if (limits > 0 && trigger !== "cleared limit") {
            assert.deepEqual(
              projection.messages.flatMap((message) =>
                message.role === "user" ? [message.text] : [],
              ),
              [
                "Do the work",
                ...Array.from(
                  { length: expected === "stays" ? 0 : limits },
                  () => "Continue where you left off.",
                ),
              ],
            );
          }
        }).pipe(Effect.provide(layerTest));
      }),
  );
});
