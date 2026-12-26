import type { ServerSettings } from "@t3tools/contracts/settings";
import {
  requireSettingsSecretLiteral,
  type SettingsSecretValue,
} from "@t3tools/contracts/settingsSecretValue";
import { gitConfigEntriesEnv } from "@t3tools/shared/git";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import {
  accountProfileFor,
  type HostAccountChoice,
  hostAccountsFor,
  readSourceControlHostSettings,
} from "@t3tools/source-control-core/shared/definition";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import * as GitHubClient from "../shared/definition.ts";
import * as GitHubCredentials from "./GitHubCredentials.ts";
import {
  parseGitHubRepositorySelector,
  resolveGitHubRepository,
} from "./gitHubRepositoryResolution.ts";

const NONE: Readonly<Record<string, Redacted.Redacted<string>>> = {};

const choosesLogin = ({ account, owners = {}, repositories = {} }: HostAccountChoice) =>
  account !== undefined || Object.keys(owners).length > 0 || Object.keys(repositories).length > 0;

const setsProfile = ({ profile, ownerProfiles = {}, repositoryProfiles = {} }: HostAccountChoice) =>
  profile !== undefined ||
  Object.keys(ownerProfiles).length > 0 ||
  Object.keys(repositoryProfiles).length > 0;

/**
 * Git's credential config for `host`, appended to the config `inherited` already passes git: the
 * helpers the user's config lists are reset to gh's, which hands git `GH_TOKEN`, so a push over
 * HTTPS acts as `login`.
 */
function gitCredentialEnvironment(
  host: string,
  login: string,
  inherited: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): Record<string, string> {
  const entries = gitConfigEntriesEnv(
    inherited,
    [
      [`credential.https://${host}.helper`, ""],
      [`credential.https://${host}.helper`, "!gh auth git-credential"],
      [`credential.https://${host}.username`, login],
    ],
    platform,
  );
  return Object.fromEntries(
    Object.entries(entries).flatMap(([name, value]) =>
      value === undefined ? [] : [[name, value] as const],
    ),
  );
}

/**
 * An agent's account-rule variables. `GH_TOKEN` only for a login Settings chose, on github.com and
 * GHE.com: gh sends it to any such host, while an Enterprise Server keeps gh's per-host login. A
 * saved or environment token outranks the choice and is never handed over.
 */
export const make = Effect.gen(function* () {
  const sourceControlHost = yield* SourceControlHost.SourceControlHost;
  const credentials = yield* GitHubCredentials.GitHubCredentials;
  const environment = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;

  const gitRead = (cwd: string, args: ReadonlyArray<string>) =>
    sourceControlHost.process
      .run({
        operation: "GitHubAgentEnvironment.resolveRepository",
        command: "git",
        args,
        cwd,
        allowNonZeroExit: true,
        timeoutMs: 5_000,
      })
      .pipe(
        Effect.map((result) => (result.exitCode === 0 ? result.stdout : "")),
        Effect.orElseSucceed(() => ""),
      );

  /** The repository `gh` would act on in `cwd`: GH_REPO, then the remotes. */
  const repositoryOf = Effect.fnUntraced(function* (cwd: string) {
    const defaultHost = (environment.GH_HOST ?? "github.com").toLowerCase();
    const override = environment.GH_REPO?.trim();
    const fromEnvironment = override ? parseGitHubRepositorySelector(override, defaultHost) : null;
    if (fromEnvironment !== null) return fromEnvironment;
    const [remotes, resolved] = yield* Effect.all(
      [
        gitRead(cwd, ["remote", "-v"]),
        gitRead(cwd, ["config", "--get-regexp", "^remote\\..*\\.gh-resolved$"]),
      ],
      { concurrency: 2 },
    );
    return resolveGitHubRepository({ remotes, resolved, hostHint: undefined, defaultHost }).locator;
  });

  /** The chosen login's token, when gh still holds it; nothing otherwise. */
  const ghToken = Effect.fnUntraced(function* (
    host: string,
    repository: string,
    chosen: ReadonlyArray<string>,
  ) {
    if (chosen.length === 0 || !GitHubCredentials.isGitHubDotCom(host)) return NONE;
    const credential = yield* credentials.get(host, repository).pipe(Effect.option);
    if (
      Option.isNone(credential) ||
      credential.value.source !== "gh" ||
      credential.value.account === undefined ||
      !chosen.includes(credential.value.account)
    ) {
      return NONE;
    }
    return {
      GH_TOKEN: Redacted.make(Redacted.value(credential.value.token), {
        label: `${host}/${credential.value.account}`,
      }),
      ...redactAll(gitCredentialEnvironment(host, credential.value.account, environment, platform)),
    };
  });

  const readGitHub = (settings: ServerSettings) =>
    readSourceControlHostSettings(
      GitHubClient.settings,
      settings.sourceControlHosts[GitHubClient.definition.kind],
    );

  /**
   * Resolving a secret provider reference can wait on the provider, so only a token saved as one
   * is read that way. One that cannot be read leaves Vercel to the CLI's own login.
   */
  const vercelTokenOf = (saved: SettingsSecretValue | undefined, key: string) =>
    typeof saved === "string" || saved === undefined
      ? Effect.succeed(saved ?? "")
      : sourceControlHost.settings.getWithSecrets(GitHubClient.definition.kind).pipe(
          Effect.flatMap((settings) =>
            requireSettingsSecretLiteral(
              readGitHub(settings).vercelTokens[key],
              settings.secretProviders,
            ),
          ),
          Effect.orElseSucceed(() => ""),
        );

  return Effect.fn("GitHubAgentEnvironment.forCheckout")(function* (
    cwd: string,
    purpose: "agent" | "git" = "agent",
  ) {
    const settings = yield* sourceControlHost.settings.get.pipe(Effect.option);
    if (Option.isNone(settings)) return NONE;
    const github = readGitHub(settings.value);
    // Runs on every turn start: don't spawn git unless an account rule could apply.
    const mayApply = Object.entries(github.hosts).some(
      ([host, choice]) =>
        setsProfile(choice) || (GitHubCredentials.isGitHubDotCom(host) && choosesLogin(choice)),
    );
    if (!mayApply) return NONE;
    const locator = yield* repositoryOf(cwd);
    if (locator === null) return NONE;
    const repository = `${locator.owner}/${locator.name}`;
    const profile = accountProfileFor(github, locator.host, repository);
    // A commit or push needs no Vercel token, and resolving one can wait on a secret provider.
    const vercel = purpose === "agent" ? profile.vercel : undefined;
    const vercelToken =
      vercel === undefined
        ? ""
        : yield* vercelTokenOf(github.vercelTokens[vercel.tokenKey], vercel.tokenKey);
    return {
      ...(yield* ghToken(
        locator.host,
        repository,
        hostAccountsFor(github.hosts[locator.host], repository),
      )),
      ...redactAll({
        ...(profile.git === undefined
          ? {}
          : {
              GIT_AUTHOR_NAME: profile.git.name,
              GIT_AUTHOR_EMAIL: profile.git.email,
              GIT_COMMITTER_NAME: profile.git.name,
              GIT_COMMITTER_EMAIL: profile.git.email,
            }),
        ...(vercelToken === "" ? {} : { VERCEL_TOKEN: vercelToken }),
        // The Vercel CLI reads no variable for its team outside a linked project, so agents
        // pass this to --scope themselves.
        ...(vercel?.team === undefined ? {} : { T3_VERCEL_SCOPE: vercel.team }),
      }),
    };
  });
});

const redactAll = (values: Record<string, string>) =>
  Object.fromEntries(
    Object.entries(values).map(([name, value]) => [name, Redacted.make(value)]),
  ) as Record<string, Redacted.Redacted<string>>;
