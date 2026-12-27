import { useAtomValue } from "@effect/atom-react";
import {
  comparableCopies,
  libraryRows,
  planKeepCopy,
  planLibraryRemoval,
  planLibrarySave,
  planLibrarySync,
  type LibraryEnvironment,
  type LibraryRow,
} from "@t3tools/client-runtime/agent-library-sync";
import { translatableError } from "@t3tools/client-runtime/errors";
import { executeAtomQuery, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type {
  LibraryInstallSkillInput,
  LibraryItem,
  LibraryItemKind,
  LibrarySyncScope,
} from "@t3tools/contracts/agentLibrary";
import { AuthTerminalOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-react";

import { settingsScopeEnvironmentLabel } from "../components/settings/settingsScopeAxis";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentAtomList, environmentIdsKey } from "./environmentAtomList";
import { useEnvironments, type EnvironmentPresentation } from "./environments";
import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";
import { useEnvironmentsWithScope } from "./session";

const quiet = { reportFailure: false };

const listAtom = (environmentId: EnvironmentId) =>
  serverEnvironment.agentLibraryList({ environmentId, input: {} });

const hasLibrary = ({
  connection,
  serverConfig,
}: Pick<EnvironmentPresentation, "connection" | "serverConfig">) =>
  connection.phase === "connected" && serverConfig?.environment.capabilities.agentLibrary === true;

/**
 * The connected environments whose library this client may change, each with its list once that is
 * read. The list query runs again for each new session, so mounting this reads once per connect.
 */
export const syncableLibrariesAtom = Atom.make((get): ReadonlyArray<LibraryEnvironment> => {
  const next: LibraryEnvironment[] = [];
  for (const [environmentId, presentation] of get(environmentPresentations.presentationsAtom)) {
    if (!hasLibrary(presentation)) continue;
    if (!get(serverEnvironment.agentLibraryPut.permissionAtom(environmentId))) continue;
    const result = get(listAtom(environmentId));
    if (result._tag === "Success" && !result.waiting) {
      next.push({ environmentId, list: result.value });
    }
  }
  const previous = Option.getOrNull(get.self<ReadonlyArray<LibraryEnvironment>>());
  return previous !== null &&
    previous.length === next.length &&
    next.every(
      ({ environmentId, list }, index) =>
        environmentId === previous[index]!.environmentId && list === previous[index]!.list,
    )
    ? previous
    : next;
}).pipe(Atom.withLabel("web-syncable-agent-libraries"));

// Its own mount, so opening a page reads again what may have been edited by hand since.
const pageListsAtom = environmentAtomList("web-agent-library-lists", (environmentId) =>
  serverEnvironment.agentLibraryList({ environmentId, input: {} }, "settings"),
);

/** Every machine's agents or skills, merged by name, for the settings pages. */
export function useAgentLibrary(kind: LibraryItemKind) {
  const { environments: known } = useEnvironments();
  const environments = known.map((environment) => ({
    ...environment,
    label: settingsScopeEnvironmentLabel(environment, known),
  }));
  const supported = environments.filter(hasLibrary);
  const results = useAtomValue(
    pageListsAtom(environmentIdsKey(supported.map(({ environmentId }) => environmentId))),
  );
  const writable = useEnvironmentsWithScope(supported, AuthTerminalOperateScope);
  const libraries = supported.flatMap(({ environmentId }, index) => {
    const list = AsyncResult.getOrElse(results[index]!, () => null);
    return list === null ? [] : [{ environmentId, list }];
  });
  return {
    environments,
    libraries,
    rows: libraryRows(kind, libraries, planLibrarySync(libraries)),
    writable,
    isLoading: results.some((result) => result._tag === "Initial"),
    failures: supported.flatMap(({ label }, index) => {
      const result = results[index]!;
      return result._tag === "Failure" ? [{ label, cause: result.cause }] : [];
    }),
    /** Connected, but running a version without the library. */
    needsUpdate: environments.filter(
      (environment) =>
        environment.connection.phase === "connected" &&
        environment.serverConfig !== null &&
        !hasLibrary(environment),
    ),
    offline: environments.filter((environment) => environment.connection.phase !== "connected"),
  };
}

export type AgentLibraryView = ReturnType<typeof useAgentLibrary>;

const LIST_TIMEOUT_MS = 10_000;

/**
 * Reads the lists again and returns those that answered. The sync host then copies whatever
 * changed to the other machines. A machine that drops while it is read never answers.
 */
const refreshLibraries = async (environmentIds: Iterable<EnvironmentId>) => {
  const lists = await Promise.all(
    [...new Set(environmentIds)].map(async (environmentId) => {
      const result = await Promise.race([
        executeAtomQuery(appAtomRegistry, listAtom(environmentId), { refresh: true, ...quiet }),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), LIST_TIMEOUT_MS)),
      ]);
      return result?._tag === "Success" ? [{ environmentId, list: result.value }] : [];
    }),
  );
  return lists.flat();
};

/** What every connected machine holds now, rather than when its list was last read. */
const readLibraries = () =>
  refreshLibraries(
    [...appAtomRegistry.get(environmentPresentations.presentationsAtom)].flatMap(
      ([environmentId, presentation]) => (hasLibrary(presentation) ? [environmentId] : []),
    ),
  );

const changedElsewhere = (name: string) =>
  Cause.fail(
    translatableError(
      msg`${{ name }} was changed on another machine in the meantime. Open it again to see the new version.`,
    ),
  );

export const getLibraryItem = (
  environmentId: EnvironmentId,
  kind: LibraryItemKind,
  name: string,
  copy?: string,
) =>
  runAtomCommand(
    appAtomRegistry,
    serverEnvironment.agentLibraryGet,
    { environmentId, input: { kind, name, ...(copy === undefined ? {} : { copy }) } },
    quiet,
  );

const putLibraryItem = (
  environmentId: EnvironmentId,
  input: {
    readonly item: LibraryItem;
    readonly scope: LibrarySyncScope;
    readonly expectedDigest: string | null;
    readonly updatedAt?: string;
  },
) =>
  runAtomCommand(
    appAtomRegistry,
    serverEnvironment.agentLibraryPut,
    { environmentId, input },
    quiet,
  );

/** Reads an item to edit, with its row as the machines hold it now. */
export async function openLibraryItem(row: LibraryRow) {
  const libraries = await readLibraries();
  const current =
    libraryRows(row.kind, libraries, planLibrarySync(libraries)).find(
      ({ name }) => name === row.name,
    ) ?? row;
  const result = await getLibraryItem(current.newest.environmentId, row.kind, row.name);
  return { row: current, result };
}

/** A machine whose copy could not be changed after the item itself was saved. */
export interface LibraryCopyFailure {
  readonly environmentId: EnvironmentId;
  readonly cause: Cause.Cause<unknown>;
}

export interface LibraryChangeResult {
  /** Why nothing was saved, or null. */
  readonly failure: Cause.Cause<unknown> | null;
  readonly copyFailures: ReadonlyArray<LibraryCopyFailure>;
}

const notSaved = (failure: Cause.Cause<unknown>): LibraryChangeResult => ({
  failure,
  copyFailures: [],
});

/** Makes copies on machines left out of a narrower scope private there. */
async function releaseCopies(
  { kind, name }: Pick<LibraryRow, "kind" | "name">,
  { leftOut, updatedAt }: Pick<ReturnType<typeof planLibrarySave>, "leftOut" | "updatedAt">,
): Promise<ReadonlyArray<LibraryCopyFailure>> {
  const released = await Promise.all(
    leftOut.map(async ({ environmentId }) => {
      const current = await getLibraryItem(environmentId, kind, name);
      const result =
        current._tag === "Failure"
          ? current
          : await putLibraryItem(environmentId, {
              item: current.value.item,
              scope: { kind: "machine" },
              updatedAt,
              expectedDigest: current.value.digest,
            });
      return result._tag === "Failure" ? [{ environmentId, cause: result.cause }] : [];
    }),
  );
  return released.flat();
}

/** Saves an edit on one machine. `row` is the item as it was, or null for a new one. */
export async function saveLibraryItem(input: {
  readonly row: LibraryRow | null;
  readonly origin: EnvironmentId;
  readonly item: LibraryItem;
  readonly scope: LibrarySyncScope;
  readonly expectedDigest: string | null;
}): Promise<LibraryChangeResult> {
  const { row, origin, item, expectedDigest } = input;
  const id = {
    kind: item.kind,
    name: item.kind === "agent" ? item.agent.name : item.skill.name,
  };
  const libraries = await readLibraries();
  const plan = planLibrarySave(libraries, { ...id, row, origin, scope: input.scope }, Date.now());
  if (plan.changed) return notSaved(changedElsewhere(id.name));
  const { scope, updatedAt } = plan;
  const saved = await putLibraryItem(origin, { item, scope, updatedAt, expectedDigest });
  const copyFailures = saved._tag === "Success" ? await releaseCopies(id, plan) : [];
  await refreshLibraries([origin, ...plan.leftOut.map((copy) => copy.environmentId)]);
  return { failure: saved._tag === "Failure" ? saved.cause : null, copyFailures };
}

/** Makes one machine's version the newest and replaces the others, hand edits included. */
export async function keepLibraryVersion(
  row: LibraryRow,
  writable: ReadonlySet<EnvironmentId>,
  origin: EnvironmentId,
  item: LibraryItem,
  digest: string,
): Promise<LibraryChangeResult> {
  const { kind, name } = row;
  const plan = planLibrarySave(
    await readLibraries(),
    { kind, name, row, origin, scope: row.scope ?? { kind: "all" } },
    Date.now(),
  );
  if (plan.changed) return notSaved(changedElsewhere(name));
  const { scope, updatedAt } = plan;
  const kept = await putLibraryItem(origin, { item, scope, updatedAt, expectedDigest: digest });
  const others = await Promise.all(
    comparableCopies(row, writable)
      .filter(
        ({ environmentId }) =>
          kept._tag === "Success" && scope.kind !== "machine" && environmentId !== origin,
      )
      .map(async ({ environmentId, entry }) => {
        const result = await putLibraryItem(environmentId, {
          item,
          scope,
          updatedAt,
          expectedDigest: entry.digest,
        });
        return result._tag === "Failure" ? [{ environmentId, cause: result.cause }] : [];
      }),
  );
  await refreshLibraries(row.copies.map((copy) => copy.environmentId));
  return { failure: kept._tag === "Failure" ? kept.cause : null, copyFailures: others.flat() };
}

/** Replaces a skill's separate folders on one machine with the version whose digest is `digest`. */
export async function keepSkillCopy(
  row: LibraryRow,
  copy: LibraryRow["copies"][number],
  item: LibraryItem,
  digest: string,
): Promise<LibraryChangeResult> {
  const { environmentId, entry } = copy;
  const plan = planKeepCopy(await readLibraries(), row, copy, digest, Date.now());
  if (plan.changed) return notSaved(changedElsewhere(row.name));
  const { scope, updatedAt } = plan;
  const kept = await putLibraryItem(environmentId, {
    item,
    scope,
    ...(updatedAt === undefined ? {} : { updatedAt }),
    expectedDigest: entry.digest,
  });
  const copyFailures =
    kept._tag === "Success" && updatedAt !== undefined
      ? await releaseCopies(row, { leftOut: plan.leftOut, updatedAt })
      : [];
  await refreshLibraries([environmentId, ...plan.leftOut.map((left) => left.environmentId)]);
  return { failure: kept._tag === "Failure" ? kept.cause : null, copyFailures };
}

/**
 * Removes every copy this client can reach, or none while an agent still names the skill.
 * `usersText` names those agents and their machines. Returns the first failure, or null.
 */
export async function removeLibraryItem(
  row: LibraryRow,
  writable: ReadonlySet<EnvironmentId>,
  usersText: (users: ReturnType<typeof planLibraryRemoval>["users"]) => string,
): Promise<Cause.Cause<unknown> | null> {
  const { changed, users, removals } = planLibraryRemoval(
    await readLibraries(),
    row,
    writable,
    Date.now(),
  );
  if (changed) return changedElsewhere(row.name);
  if (users.length > 0) {
    return Cause.fail(
      translatableError(
        msg`${{ name: row.name }} is still in use: ${{ agents: usersText(users) }}. Take it off these agents first.`,
      ),
    );
  }
  const results = await Promise.all(
    removals.map((removal) =>
      runAtomCommand(appAtomRegistry, serverEnvironment.agentLibraryRemove, removal, quiet),
    ),
  );
  await refreshLibraries(removals.map(({ environmentId }) => environmentId));
  const failed = results.find((result) => result._tag === "Failure");
  return failed?._tag === "Failure" ? failed.cause : null;
}

export const inspectSkillSource = (environmentId: EnvironmentId, source: string) =>
  runAtomCommand(
    appAtomRegistry,
    serverEnvironment.agentLibraryInspectSource,
    { environmentId, input: { source } },
    quiet,
  );

/** Installs one after another and stops at the first failure. `row` is the skill it replaces. */
export async function installSkills(
  environmentId: EnvironmentId,
  skills: ReadonlyArray<LibraryInstallSkillInput & { readonly row: LibraryRow | null }>,
): Promise<LibraryChangeResult> {
  const libraries = await readLibraries();
  const copyFailures: LibraryCopyFailure[] = [];
  const touched = new Set([environmentId]);
  let failure: LibraryChangeResult["failure"] = null;
  for (const { row, ...input } of skills) {
    const id = { kind: "skill" as const, name: input.name };
    const plan = planLibrarySave(
      libraries,
      { ...id, row, origin: environmentId, scope: input.scope },
      Date.now(),
    );
    if (plan.changed) {
      failure = changedElsewhere(input.name);
      break;
    }
    const { scope, updatedAt } = plan;
    const installed = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.agentLibraryInstallSkill,
      { environmentId, input: { ...input, scope } },
      quiet,
    );
    if (installed._tag === "Failure") {
      failure = installed.cause;
      break;
    }
    // The server stamps an install by its own clock, which may be behind the version it replaces.
    if (installed.value.sync.updatedAt < updatedAt) {
      const current = await getLibraryItem(environmentId, id.kind, id.name);
      const stamped =
        current._tag === "Failure"
          ? current
          : await putLibraryItem(environmentId, {
              item: current.value.item,
              scope,
              updatedAt,
              expectedDigest: current.value.digest,
            });
      if (stamped._tag === "Failure") {
        failure = stamped.cause;
        break;
      }
    }
    copyFailures.push(...(await releaseCopies(id, plan)));
    for (const copy of plan.leftOut) touched.add(copy.environmentId);
  }
  await refreshLibraries(touched);
  return { failure, copyFailures };
}

export const checkSkillUpdates = (environmentId: EnvironmentId) =>
  runAtomCommand(
    appAtomRegistry,
    serverEnvironment.agentLibraryCheckUpdates,
    { environmentId, input: {} },
    quiet,
  );
