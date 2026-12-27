import type { LibraryAgent } from "@t3tools/contracts/agentLibrary";
import type { ProviderOptionSelection } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as AgentLibrary from "../agentLibrary/AgentLibrary.ts";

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

export const ThreadAgentError = Schema.Union([
  ThreadAgentUnsupportedProviderError,
  ThreadAgentNotFoundError,
  ThreadAgentUnreadableError,
]);
export type ThreadAgentError = typeof ThreadAgentError.Type;
export const isThreadAgentError = Schema.is(ThreadAgentError);

/** Claude runs an unknown agent name as a normal session, so every start resolves it here first. */
export const makeResolve = Effect.gen(function* () {
  // Optional so the orchestration core keeps running without the library in tests.
  const library = yield* Effect.serviceOption(AgentLibrary.AgentLibrary);
  return Effect.fn("ThreadAgent.resolve")(function* (input: {
    readonly driverKind: string;
    readonly name: string;
  }): Effect.fn.Return<LibraryAgent, ThreadAgentError> {
    const target = { agentName: input.name, driverKind: input.driverKind };
    if (AGENT_DRIVERS[input.driverKind] === undefined) {
      return yield* new ThreadAgentUnsupportedProviderError(target);
    }
    if (Option.isNone(library)) return yield* new ThreadAgentNotFoundError(target);
    return yield* library.value.resolveForThread(input).pipe(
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

/** `inherited` with the agent's own model and effort, for a caller that chose neither. */
export function agentModelSelection(
  provider: ServerProvider,
  agent: LibraryAgent,
  inherited: ModelSelection,
): ModelSelection {
  const model = agentModel(provider, agent) ?? inherited.model;
  const effort = agentEffort(provider, agent, model);
  // Options belong to a model, so another one starts from its own defaults.
  const kept = model === inherited.model ? (inherited.options ?? []) : [];
  const options =
    effort === undefined ? kept : [...kept.filter(({ id }) => id !== effort.id), effort];
  return {
    instanceId: inherited.instanceId,
    model,
    ...(options.length === 0 ? {} : { options }),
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
