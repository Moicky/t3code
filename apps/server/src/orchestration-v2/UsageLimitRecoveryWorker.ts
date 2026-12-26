import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { routineSpan } from "@t3tools/shared/observability";
import { limitRecoveryCommand, MAX_OVERDUE_ARM_MS } from "./usageLimitRecovery.ts";

// ponytail: polls while a recent limit has no failover target, since no event marks another
// account's window resetting; a wake per account reset would replace it.
const FAILOVER_RECHECK_MS = 60_000;

// Events that can make a thread a candidate or change its command; streaming items cannot.
const affectsLimitRecovery = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type === "runtime-request.updated" ||
  event.type.startsWith("provider-session.") ||
  (event.type === "turn-item.updated" && event.payload.type === "error");

const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const due = DueHint.make();
  // A refused failover attempt waits a recheck interval, so its own refusal event cannot loop it.
  const refusedFailovers = new Map<string, number>();
  yield* forkParked(
    Stream.runForEach(orchestrator.streamReactorEvents("withTurnItems"), (event) =>
      affectsLimitRecovery(event) ? due.invalidate : Effect.void,
    ),
  );
  yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));
  return Effect.fn("UsageLimitRecoveryWorker.sweep", { attributes: routineSpan })(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const preferences = yield* settings.getSettings;
    const failover = preferences.usageFailover.enabled;
    // Failover reaches only recent limits, so turning it on never revives abandoned threads.
    const candidates = yield* projections.getLimitRecoveryCandidates({
      now,
      autoResume: preferences.autoResumeLimitedThreads,
      snooze: preferences.snoozeLimitedThreads,
      ...(failover
        ? { failoverSince: DateTime.subtract(now, { milliseconds: MAX_OVERDUE_ARM_MS }) }
        : {}),
    });
    for (const [runId, retryAt] of refusedFailovers) {
      if (retryAt <= nowMs) refusedFailovers.delete(runId);
    }
    let acted = false;
    let waitingForFailover = false;
    for (const thread of candidates) {
      const resetMs =
        thread.usageLimitResetAt == null ? null : Date.parse(thread.usageLimitResetAt);
      const limitHolds =
        failover &&
        thread.latestRunId !== null &&
        nowMs - DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt) <=
          MAX_OVERDUE_ARM_MS &&
        (resetMs === null || resetMs > nowMs);
      if (limitHolds && thread.latestRunId !== null && !refusedFailovers.has(thread.latestRunId)) {
        const tookOver = yield* orchestrator
          .failOverLimitedThread({ threadId: thread.id, runId: thread.latestRunId })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.limit-failover.failed", {
                threadId: thread.id,
                cause,
              }).pipe(Effect.as(false)),
            ),
          );
        if (tookOver) {
          refusedFailovers.delete(thread.latestRunId);
          acted = true;
          continue;
        }
        refusedFailovers.set(thread.latestRunId, nowMs + FAILOVER_RECHECK_MS);
      }
      if (limitHolds) waitingForFailover = true;
      // Without a target, today's recovery runs, and the sweep keeps looking for one.
      const command = limitRecoveryCommand(
        thread,
        preferences.autoResumeLimitedThreads,
        nowMs,
        preferences.snoozeLimitedThreads,
      );
      if (command === null) continue;
      acted = true;
      yield* Effect.gen(function* () {
        if (command.type === "thread.metadata.update" && command.limitRecovery != null) {
          yield* orchestrator.autoArmLimitRecovery({
            commandId: command.commandId,
            threadId: command.threadId,
            limitRecovery: command.limitRecovery,
          });
        } else {
          yield* threads.dispatch(command);
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.limit-recovery.dispatch-failed", {
            threadId: thread.id,
            cause,
          }),
        ),
      );
    }
    // A sweep that acted, or failed to, re-checks on the next tick.
    if (acted) return;
    const wakeAt = yield* projections.getLimitRecoveryWakeAt(now);
    yield* due.record(
      readVersion,
      Math.min(wakeAt ?? Infinity, waitingForFailover ? nowMs + FAILOVER_RECHECK_MS : Infinity),
      nowMs,
    );
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("usage-limit-recovery", sweep());
  }),
);
