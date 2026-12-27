import type { LibraryAgent } from "@t3tools/contracts/agentLibrary";
import type { ProviderOptionSelection } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as AgentLibrary from "../agentLibrary/AgentLibrary.ts";
import { claudeThreadAgent } from "./claudeThreadAgent.ts";

const AGENT_DRIVERS: Readonly<Record<string, string>> = {
  claudeAgent: "Claude",
  codex: "Codex",
  antigravity: "Antigravity",
};

export class ThreadAgentUnsupportedProviderError extends Schema.TaggedError<ThreadAgentUnsupportedProviderError>()(
  "ThreadAgentUnsupportedProviderError",
  { agentName: Schema.String, driverKind: Schema.String },
) {
  override get message(): string {
    return `Agent "${this.agentName}" cannot run on provider ${this.driverKind}. Only Claude, Codex and Antigravity threads can run as an agent.`;
  }
}

export class ThreadAgentNotFoundError extends Schema.TaggedError<ThreadAgentNotFoundError>()(
  "ThreadAgentNotFoundError",
  { agentName: Schema.String, driverKind: Schema.String },
) {
  override get message(): string {
    return `Agent "${this.agentName}" is not defined for ${AGENT_DRIVERS[this.driverKind] ?? this.driverKind} in this environment.`;
  }
}

export class ThreadAgentUnreadableError extends Schema.TaggedError<ThreadAgentUnreadableError>()(
  "ThreadAgentUnreadableError",
  { agentName: Schema.String, reason: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Agent "${this.agentName}" cannot be used: its definition is ${this.reason === "invalid" ? "invalid" : "unreadable"}.`;
  }
}

/** Running it anyway would drop a limit its author set, or something it relies on. */
export class ThreadAgentUnsupportedOptionError extends Schema.TaggedError<ThreadAgentUnsupportedOptionError>()(
  "ThreadAgentUnsupportedOptionError",
  { agentName: Schema.String, problem: Schema.String },
) {
  override get message(): string {
    return `Agent "${this.agentName}" cannot run as a thread: ${this.problem}.`;
  }
}

export const ThreadAgentError = Schema.Union([
  ThreadAgentUnsupportedProviderError,
  ThreadAgentNotFoundError,
  ThreadAgentUnreadableError,
  ThreadAgentUnsupportedOptionError,
]);
export type ThreadAgentError = typeof ThreadAgentError.Type;
export const isThreadAgentError = Schema.is(ThreadAgentError);

/** Codex settings that limit an agent and that T3 Code sets for the whole session instead. */
const CODEX_LIMITS = [
  "sandbox_mode",
  "sandbox_workspace_write",
  "approval_policy",
  "default_permissions",
  "permissions",
];

function unsupportedOption(driverKind: string, agent: LibraryAgent): string | undefined {
  const cannotApply = (names: ReadonlyArray<string>) =>
    names.length === 0
      ? undefined
      : `T3 Code cannot apply its ${names.join(", ")} to a ${AGENT_DRIVERS[driverKind]} thread`;
  if (driverKind === "claudeAgent") {
    const claude = claudeThreadAgent(agent);
    return typeof claude === "string" ? claude : undefined;
  }
  if (driverKind === "antigravity") {
    const { tools, commandExecutionPolicy } = agent.antigravity ?? {};
    return cannotApply([
      ...(tools === undefined ? [] : ["tools"]),
      ...(commandExecutionPolicy === undefined ? [] : ["commandExecutionPolicy"]),
    ]);
  }
  const extra = agent.codex?.extra ?? {};
  const switchedOff = ["features", "tools"].flatMap((table) =>
    Object.entries(extra[table] ?? {}).flatMap(([name, value]) =>
      value === false ? [`${table}.${name}`] : [],
    ),
  );
  return cannotApply([
    ...CODEX_LIMITS.filter((name) => extra[name] !== undefined),
    ...(extra.web_search === "disabled" ? ["web_search"] : []),
    ...switchedOff,
  ]);
}

/** Claude runs an unknown agent name as a normal session, so every start resolves it here first. */
export const makeResolve = Effect.gen(function* () {
  // Optional so the orchestration core keeps running without the library in tests.
  const library = yield* Effect.serviceOption(AgentLibrary.AgentLibrary);
  return Effect.fn("ThreadAgent.resolve")(function* (input: {
    readonly driverKind: string;
    /** Each instance has its own config folder, and so its own agents. */
    readonly instanceId: ModelSelection["instanceId"];
    readonly name: string;
  }): Effect.fn.Return<LibraryAgent, ThreadAgentError> {
    const target = { agentName: input.name, driverKind: input.driverKind };
    if (AGENT_DRIVERS[input.driverKind] === undefined) {
      return yield* new ThreadAgentUnsupportedProviderError(target);
    }
    if (Option.isNone(library)) return yield* new ThreadAgentNotFoundError(target);
    const agent = yield* library.value.resolveForThread(input).pipe(
      Effect.mapError((cause) =>
        cause.reason === "not-found"
          ? new ThreadAgentNotFoundError(target)
          : new ThreadAgentUnreadableError({
              agentName: input.name,
              reason: cause.reason,
              cause,
            }),
      ),
    );
    const problem = unsupportedOption(input.driverKind, agent);
    if (problem !== undefined) {
      return yield* new ThreadAgentUnsupportedOptionError({ agentName: input.name, problem });
    }
    return agent;
  });
});

const advertisedModel = (provider: ServerProvider, model: string) => {
  const wanted = model.toLowerCase();
  return provider.models.find(
    ({ slug, aliases }) =>
      slug.toLowerCase() === wanted || aliases?.some((alias) => alias.toLowerCase() === wanted),
  );
};

/** The model the agent names, as `provider` advertises it. Undefined: it takes its caller's. */
export function agentModel(provider: ServerProvider, agent: LibraryAgent): string | undefined {
  const model = agentOptions(provider, agent)?.model?.trim();
  if (!model || model === "inherit") return undefined;
  // Claude Code also takes a context window suffix, such as `opus[1m]`.
  return (
    (
      advertisedModel(provider, model) ??
      advertisedModel(provider, model.replace(/\[[^\]]*\]$/, ""))
    )?.slug ?? model
  );
}

/** The agent's effort as `model`'s own option. Undefined when it has none or the model lacks it. */
export function agentEffort(
  provider: ServerProvider,
  agent: LibraryAgent,
  model: string,
): ProviderOptionSelection | undefined {
  const options = agentOptions(provider, agent);
  const effort = options !== undefined && "effort" in options ? options.effort : undefined;
  if (effort === undefined) return undefined;
  const descriptor = advertisedModel(provider, model)?.capabilities?.optionDescriptors?.find(
    (candidate) => candidate.type === "select" && candidate.role === "reasoning",
  );
  return descriptor?.type === "select" && descriptor.options.some(({ id }) => id === effort)
    ? { id: descriptor.id, value: effort }
    : undefined;
}

/** The parts of a selection its caller named itself; an agent fills only the others. */
export const ChosenSelectionParts = Schema.Struct({
  model: Schema.Boolean,
  options: Schema.Boolean,
});
export type ChosenSelectionParts = typeof ChosenSelectionParts.Type;

/** `selection` with the agent's own model and effort, each only where the caller chose none. */
export function agentModelSelection(
  provider: ServerProvider,
  agent: LibraryAgent,
  selection: ModelSelection,
  chosen: ChosenSelectionParts = { model: false, options: false },
): ModelSelection {
  const model = (chosen.model ? undefined : agentModel(provider, agent)) ?? selection.model;
  const effort = agentEffort(provider, agent, model);
  // Options belong to a model, so another one starts from its own defaults.
  const kept = chosen.options || model === selection.model ? (selection.options ?? []) : [];
  const keepsEffort =
    effort === undefined ||
    (chosen.options && (kept.length === 0 || kept.some(({ id }) => id === effort.id)));
  const options = keepsEffort ? kept : [...kept.filter(({ id }) => id !== effort.id), effort];
  return {
    instanceId: selection.instanceId,
    model,
    ...(options.length === 0 && !chosen.options ? {} : { options }),
  };
}

function agentOptions(provider: ServerProvider, agent: LibraryAgent) {
  switch (provider.driver) {
    case "claudeAgent":
      return agent.claude;
    case "codex":
      return agent.codex;
    case "antigravity":
      return agent.antigravity;
    default:
      return undefined;
  }
}
