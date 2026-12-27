import { useAtomValue } from "@effect/atom-react";
import {
  libraryRows,
  libraryScopeIncludes,
  planLibrarySync,
  type LibraryEnvironment,
  type LibraryRow,
} from "@t3tools/client-runtime/agent-library-sync";
import { executeAtomQuery, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type {
  LibraryInstallSkillInput,
  LibraryItem,
  LibraryItemKind,
  LibrarySyncScope,
} from "@t3tools/contracts/agentLibrary";
import { AuthTerminalOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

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
  const { environments } = useEnvironments();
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

/** Reads the lists again. The sync host then copies whatever changed to the other machines. */
const refreshLibraries = (environmentIds: Iterable<EnvironmentId>) =>
  Promise.all(
    [...new Set(environmentIds)].map((environmentId) =>
      executeAtomQuery(appAtomRegistry, listAtom(environmentId), { refresh: true, ...quiet }),
    ),
  );

export const getLibraryItem = (environmentId: EnvironmentId, kind: LibraryItemKind, name: string) =>
  runAtomCommand(
    appAtomRegistry,
    serverEnvironment.agentLibraryGet,
    { environmentId, input: { kind, name } },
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

/**
 * Copies on machines left out of a narrower scope become private there. Otherwise their old
 * record would keep spreading the version they stopped at.
 */
async function releaseLeftOutCopies(
  row: LibraryRow,
  origin: EnvironmentId,
  scope: LibrarySyncScope,
) {
  const leftOut = row.copies.filter(
    ({ environmentId, entry }) =>
      environmentId !== origin &&
      entry.sync !== undefined &&
      entry.sync.scope.kind !== "machine" &&
      !libraryScopeIncludes(scope, environmentId),
  );
  await Promise.all(
    leftOut.map(async ({ environmentId }) => {
      const current = await getLibraryItem(environmentId, row.kind, row.name);
      if (current._tag === "Failure") return;
      await putLibraryItem(environmentId, {
        item: current.value.item,
        scope: { kind: "machine" },
        expectedDigest: current.value.digest,
      });
    }),
  );
}

/** Saves an edit on one machine. `row` is the item as it was, or null for a new one. */
export async function saveLibraryItem(input: {
  readonly row: LibraryRow | null;
  readonly origin: EnvironmentId;
  readonly item: LibraryItem;
  readonly scope: LibrarySyncScope;
  readonly expectedDigest: string | null;
}) {
  const { row, origin, item, scope, expectedDigest } = input;
  const result = await putLibraryItem(origin, { item, scope, expectedDigest });
  if (result._tag === "Success" && row !== null) await releaseLeftOutCopies(row, origin, scope);
  await refreshLibraries([origin, ...(row?.copies.map((copy) => copy.environmentId) ?? [])]);
  return result;
}

/** The scope of the version saved last among the synced copies. */
const sharedScope = (row: LibraryRow): LibrarySyncScope =>
  row.copies
    .flatMap(({ entry }) => (entry.sync && entry.sync.scope.kind !== "machine" ? [entry.sync] : []))
    .toSorted((left, right) => (left.updatedAt > right.updatedAt ? -1 : 1))[0]?.scope ?? {
    kind: "all",
  };

/** The copies a conflict is between: those that should all be the same. */
export const conflictingCopies = (row: LibraryRow) => {
  const scope = sharedScope(row);
  return row.copies.filter(
    ({ environmentId, entry }) =>
      entry.problem === undefined && libraryScopeIncludes(scope, environmentId),
  );
};

/** Makes one machine's version the newest and replaces the others, hand edits included. */
export async function keepLibraryVersion(
  row: LibraryRow,
  origin: EnvironmentId,
  item: LibraryItem,
  digest: string,
) {
  const scope = sharedScope(row);
  const kept = await putLibraryItem(origin, { item, scope, expectedDigest: digest });
  let result = kept;
  if (kept._tag === "Success") {
    const { updatedAt } = kept.value.sync;
    const others = await Promise.all(
      conflictingCopies(row)
        .filter(({ environmentId }) => environmentId !== origin)
        .map(({ environmentId, entry }) =>
          putLibraryItem(environmentId, { item, scope, updatedAt, expectedDigest: entry.digest }),
        ),
    );
    result = others.find((other) => other._tag === "Failure") ?? kept;
  }
  await refreshLibraries(row.copies.map((copy) => copy.environmentId));
  return result;
}

/** Removes every copy this client can reach. Returns the first failure, or null. */
export async function removeLibraryItem(row: LibraryRow, writable: ReadonlySet<EnvironmentId>) {
  const copies = row.copies.filter(({ environmentId }) => writable.has(environmentId));
  const results = await Promise.all(
    copies.map(({ environmentId, entry }) =>
      runAtomCommand(
        appAtomRegistry,
        serverEnvironment.agentLibraryRemove,
        { environmentId, input: { kind: row.kind, name: row.name, expectedDigest: entry.digest } },
        quiet,
      ),
    ),
  );
  await refreshLibraries(copies.map(({ environmentId }) => environmentId));
  return results.find((result) => result._tag === "Failure") ?? null;
}

export const inspectSkillSource = (environmentId: EnvironmentId, source: string) =>
  runAtomCommand(
    appAtomRegistry,
    serverEnvironment.agentLibraryInspectSource,
    { environmentId, input: { source } },
    quiet,
  );

/** Installs one after another and stops at the first failure, which it returns, or null. */
export async function installSkills(
  environmentId: EnvironmentId,
  skills: ReadonlyArray<LibraryInstallSkillInput>,
) {
  let failure = null;
  for (const input of skills) {
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.agentLibraryInstallSkill,
      { environmentId, input },
      quiet,
    );
    if (result._tag === "Failure") {
      failure = result;
      break;
    }
  }
  await refreshLibraries([environmentId]);
  return failure;
}

export const checkSkillUpdates = (environmentId: EnvironmentId) =>
  runAtomCommand(
    appAtomRegistry,
    serverEnvironment.agentLibraryCheckUpdates,
    { environmentId, input: {} },
    quiet,
  );
