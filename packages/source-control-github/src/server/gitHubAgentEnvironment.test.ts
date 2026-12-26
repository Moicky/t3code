import { describe, expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as GitHubAgentEnvironment from "./gitHubAgentEnvironment.ts";
import * as GitHubCredentials from "./GitHubCredentials.ts";
import type { AccountProfile } from "@t3tools/source-control-core/shared/definition";

const forCheckout = (input: {
  readonly remote: string;
  readonly hosts: Record<
    string,
    {
      readonly account?: string;
      readonly enabled?: boolean;
      readonly owners?: Record<string, string>;
      readonly profile?: AccountProfile;
      readonly ownerProfiles?: Record<string, AccountProfile>;
      readonly repositoryProfiles?: Record<string, AccountProfile>;
    }
  >;
  readonly vercelTokens?: Record<string, string>;
  readonly environment?: Record<string, string>;
  readonly credential: Omit<GitHubCredentials.GitHubCredential, "host" | "fingerprint">;
}) =>
  Effect.gen(function* () {
    const make = yield* GitHubAgentEnvironment.make;
    const environment = yield* make("/repo");
    return Object.fromEntries(
      Object.entries(environment).map(([name, value]) => [
        name,
        value.label === undefined
          ? Redacted.value(value)
          : { token: Redacted.value(value), account: value.label },
      ]),
    );
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        TestSourceControlHost.layer({
          settings: applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
            sourceControlHosts: {
              github: {
                hosts: Object.fromEntries(
                  Object.entries(input.hosts).map(([host, choice]) => [
                    host,
                    { enabled: true, ...choice },
                  ]),
                ),
                vercelTokens: input.vercelTokens ?? {},
              },
            },
          }),
          process: {
            run: (run) =>
              Effect.succeed({
                exitCode: ChildProcessSpawner.ExitCode(0),
                stdout: run.args[0] === "remote" ? `origin\t${input.remote} (fetch)\n` : "",
                stderr: "",
                stdoutTruncated: false,
                stderrTruncated: false,
              }),
          },
        }),
        Layer.succeed(
          GitHubCredentials.GitHubCredentials,
          GitHubCredentials.GitHubCredentials.of({
            get: (host) => Effect.succeed({ host, fingerprint: "fp", ...input.credential }),
            saved: () => Effect.succeedNone,
            fingerprint: () => Effect.succeed("fp"),
            invalidate: () => Effect.void,
          }),
        ),
      ),
    ),
    Effect.provideService(HostProcess.Environment, input.environment ?? {}),
  );

describe("GitHubAgentEnvironment", () => {
  it.effect("hands an agent the login Settings chose for the checkout's repository", () =>
    Effect.gen(function* () {
      const work = { token: Redacted.make("work-token"), source: "gh" as const, account: "work" };
      const owners = { "github.com": { owners: { acme: "work" } } };
      expect(
        yield* forCheckout({
          remote: "https://github.com/acme/web.git",
          hosts: owners,
          credential: work,
        }),
      ).toEqual({
        GH_TOKEN: { token: "work-token", account: "github.com/work" },
        // A push over HTTPS goes through gh too, so it acts as the same login.
        GIT_CONFIG_COUNT: "3",
        GIT_CONFIG_KEY_0: "credential.https://github.com.helper",
        GIT_CONFIG_VALUE_0: "",
        GIT_CONFIG_KEY_1: "credential.https://github.com.helper",
        GIT_CONFIG_VALUE_1: "!gh auth git-credential",
        GIT_CONFIG_KEY_2: "credential.https://github.com.username",
        GIT_CONFIG_VALUE_2: "work",
      });
      // Nothing chosen leaves the agent's own gh login alone.
      expect(
        yield* forCheckout({
          remote: "https://github.com/acme/web.git",
          hosts: {},
          credential: work,
        }),
      ).toEqual({});
      // Git config the server inherited stays; ours is appended after it.
      expect(
        yield* forCheckout({
          remote: "https://github.com/acme/web.git",
          hosts: owners,
          credential: work,
          environment: { GIT_CONFIG_COUNT: "1" },
        }),
      ).toMatchObject({
        GIT_CONFIG_COUNT: "4",
        GIT_CONFIG_KEY_1: "credential.https://github.com.helper",
        GIT_CONFIG_VALUE_3: "work",
      });
      // A chosen login gh no longer holds fell back to the active one, which gh uses anyway.
      expect(
        yield* forCheckout({
          remote: "https://github.com/acme/web.git",
          hosts: owners,
          credential: { ...work, account: "personal" },
        }),
      ).toEqual({});
      // A saved token outranks the choice for T3 Code and is never handed to an agent.
      expect(
        yield* forCheckout({
          remote: "https://github.com/acme/web.git",
          hosts: owners,
          credential: { token: Redacted.make("saved"), source: "settings" },
        }),
      ).toEqual({});
      // gh would send GH_TOKEN to any github.com-like host; an Enterprise Server keeps its own.
      expect(
        yield* forCheckout({
          remote: "https://ghe.example.test/acme/web.git",
          hosts: { "ghe.example.test": { owners: { acme: "work" } } },
          credential: work,
        }),
      ).toEqual({});
    }),
  );

  it.effect("gives an agent the git identity and Vercel account of the most specific rule", () =>
    Effect.gen(function* () {
      const settled = { token: Redacted.make("saved"), source: "settings" as const };
      const hosts = {
        "github.com": {
          profile: { gitName: "Me", gitEmail: "me@home.test" },
          ownerProfiles: {
            acme: { gitName: "Acme", gitEmail: "me@acme.test", vercelTeam: "acme-team" },
          },
          repositoryProfiles: { "acme/site": { vercelTeam: "site-team" } },
        },
      };
      const vercelTokens = {
        "github.com/acme": "acme-vercel",
        "github.com/acme/site": "site-vercel",
        "github.com/solo": "solo-vercel",
      };
      const environmentFor = (remote: string) =>
        forCheckout({ remote, hosts, vercelTokens, credential: settled });
      expect(yield* environmentFor("https://github.com/acme/web.git")).toEqual({
        GIT_AUTHOR_NAME: "Acme",
        GIT_AUTHOR_EMAIL: "me@acme.test",
        GIT_COMMITTER_NAME: "Acme",
        GIT_COMMITTER_EMAIL: "me@acme.test",
        VERCEL_TOKEN: "acme-vercel",
        T3_VERCEL_SCOPE: "acme-team",
      });
      // Each comes whole from its own most specific rule: the repository's Vercel team never
      // pairs with its owner's token.
      expect(yield* environmentFor("https://github.com/acme/site.git")).toMatchObject({
        GIT_AUTHOR_NAME: "Acme",
        VERCEL_TOKEN: "site-vercel",
        T3_VERCEL_SCOPE: "site-team",
      });
      // A host turned off in Settings hands nothing over.
      expect(
        yield* forCheckout({
          remote: "https://github.com/acme/web.git",
          hosts: { "github.com": { ...hosts["github.com"], enabled: false } },
          vercelTokens,
          credential: settled,
        }),
      ).toEqual({});
      // A token alone sets Vercel up; the host's identity covers an owner with none.
      expect(yield* environmentFor("https://github.com/solo/app.git")).toEqual({
        GIT_AUTHOR_NAME: "Me",
        GIT_AUTHOR_EMAIL: "me@home.test",
        GIT_COMMITTER_NAME: "Me",
        GIT_COMMITTER_EMAIL: "me@home.test",
        VERCEL_TOKEN: "solo-vercel",
      });
    }),
  );
});
