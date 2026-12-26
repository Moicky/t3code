import type { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { SourceControlDrivers } from "./builtInDrivers.ts";
import * as SourceControlProviderRegistry from "./SourceControlProviderRegistry.ts";

/** What the forge of a checkout adds to the environment of the agents working in it. */
export class AgentSourceControlEnvironment extends Context.Service<
  AgentSourceControlEnvironment,
  {
    readonly forCheckout: (
      cwd: string,
    ) => Effect.Effect<Readonly<Record<string, Redacted.Redacted<string>>>>;
  }
>()("t3/sourceControl/AgentSourceControlEnvironment") {}

const NONE: Readonly<Record<string, Redacted.Redacted<string>>> = {};
const none = AgentSourceControlEnvironment.of({
  forCheckout: Effect.fn("AgentSourceControlEnvironment.none")(function* () {
    return yield* Effect.succeed(NONE);
  }),
});

// Runtimes without source control, such as the CLI's, build the orchestration runtime too, so
// both services are optional here rather than requirements every such runtime must satisfy.
export const layer = Layer.effect(
  AgentSourceControlEnvironment,
  Effect.gen(function* () {
    const identities = yield* Effect.serviceOption(
      RepositoryIdentityResolver.RepositoryIdentityResolver,
    );
    const drivers = yield* Effect.serviceOption(SourceControlDrivers);
    if (Option.isNone(identities) || Option.isNone(drivers)) {
      return none;
    }
    return AgentSourceControlEnvironment.of({
      forCheckout: Effect.fn("AgentSourceControlEnvironment.forCheckout")(function* (cwd) {
        // A checkout whose repository cannot be read gets nothing from its forge.
        const identity = yield* identities.value
          .resolve(cwd)
          .pipe(Effect.orElseSucceed(() => null));
        if (identity?.provider === undefined) return NONE;
        const driver = yield* drivers.value.get(identity.provider);
        if (driver?.agentEnvironment === undefined) return NONE;
        return yield* driver.agentEnvironment(cwd);
      }),
    });
  }),
);

/** For runtimes without source control, such as tests and the CLI. */
export const layerNone = Layer.succeed(AgentSourceControlEnvironment, none);

/**
 * Runs a commit or push T3 Code makes itself as the checkout's account rule: the same git
 * identity and HTTPS credentials its agents get. Nothing else from the agent's variables, which
 * the repository's hooks would see.
 */
export const makeAsCheckoutAccount = Effect.gen(function* () {
  const registry = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
  const drivers = yield* Effect.serviceOption(SourceControlDrivers);
  const gitEnvironment = Effect.fn("AgentSourceControlEnvironment.gitEnvironment")(function* (
    cwd: string,
    knownKind: SourceControlProviderKind | undefined,
  ) {
    if (Option.isNone(drivers)) return {};
    const kind =
      knownKind ??
      (yield* registry.resolveHandle({ cwd }).pipe(
        Effect.map((handle) => handle.provider.kind),
        Effect.orElseSucceed(() => undefined),
      ));
    if (kind === undefined) return {};
    const driver = yield* drivers.value.get(kind);
    if (driver?.agentEnvironment === undefined) return {};
    const environment = yield* driver.agentEnvironment(cwd, "git");
    return Object.fromEntries(
      Object.entries(environment).flatMap(([name, value]) =>
        name === "GH_TOKEN" || name.startsWith("GIT_") ? [[name, Redacted.value(value)]] : [],
      ),
    );
  });
  /** `kind`, when the caller knows it, skips the provider lookup, which caches a folder briefly. */
  return <A, E, R>(cwd: string, effect: Effect.Effect<A, E, R>, kind?: SourceControlProviderKind) =>
    effect.pipe(
      Effect.provideServiceEffect(GitVcsDriver.AccountEnvironment, gitEnvironment(cwd, kind)),
    );
});
