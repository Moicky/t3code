import type {
  LibraryAgentEntry,
  LibraryGetInput,
  LibraryGetResult,
  LibraryHarness,
  LibraryItemKind,
  LibraryListResult,
  LibraryPutInput,
  LibraryRemoveInput,
  LibrarySkillEntry,
  LibrarySyncRecord,
  LibrarySyncScope,
  LibraryTombstone,
} from "@t3tools/contracts/agentLibrary";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

/** One connected environment with the capability, and what its library holds. */
export interface LibraryEnvironment {
  readonly environmentId: EnvironmentId;
  readonly list: LibraryListResult;
}

type LibraryEntry = LibraryAgentEntry | LibrarySkillEntry;

interface OperationFields {
  readonly environmentId: EnvironmentId;
  readonly kind: LibraryItemKind;
  readonly name: string;
}

export type LibrarySyncOperation =
  | (OperationFields & {
      readonly type: "put";
      readonly sourceEnvironmentId: EnvironmentId;
      /** What the source holds. An item that has changed since is left for the next plan. */
      readonly digest: string;
      readonly scope: LibrarySyncScope;
      readonly updatedAt: string;
      readonly expectedDigest: string | null;
    })
  | (OperationFields & {
      readonly type: "remove";
      readonly expectedDigest: string;
      readonly tombstone: LibraryTombstone;
    });

export interface LibrarySyncConflict extends OperationFields {
  /**
   * `edited`: its files changed outside T3 Code. `unmanaged`: another item has the name there.
   * `removed`: deleted elsewhere, but its files changed here.
   */
  readonly reason: "edited" | "unmanaged" | "removed" | "problem" | "missing-skill";
  /** The skill an agent needs first, for `missing-skill`. */
  readonly skill?: string;
}

export interface LibrarySyncPlan {
  readonly operations: ReadonlyArray<LibrarySyncOperation>;
  readonly conflicts: ReadonlyArray<LibrarySyncConflict>;
}

/** Hermes has no `Map.groupBy`. */
const groupBy = <A, K>(items: ReadonlyArray<A>, keyOf: (item: A) => K) => {
  const groups = new Map<K, A[]>();
  for (const item of items) {
    const group = groups.get(keyOf(item));
    if (group) group.push(item);
    else groups.set(keyOf(item), [item]);
  }
  return groups;
};

const itemKey = (kind: LibraryItemKind, name: string) => `${kind}:${name}`;

const entriesOf = (list: LibraryListResult, kind: LibraryItemKind): ReadonlyArray<LibraryEntry> =>
  kind === "agent" ? list.agents : list.skills;

export const libraryScopeIncludes = (scope: LibrarySyncScope, environmentId: EnvironmentId) =>
  scope.kind === "all" ||
  (scope.kind === "selected" && scope.environmentIds.includes(environmentId));

interface Copy {
  readonly environmentId: EnvironmentId;
  readonly entry: LibraryEntry;
}

interface SharedVersion {
  readonly scope: LibrarySyncScope;
  readonly updatedAt: string;
  /** Null for a removal. */
  readonly digest: string | null;
  readonly tombstone?: LibraryTombstone;
}

/** Newest first. At the same time an item wins over its removal, then the digest decides. */
const compareVersions = (left: SharedVersion, right: SharedVersion) => {
  if (left.updatedAt !== right.updatedAt) return left.updatedAt > right.updatedAt ? -1 : 1;
  if (left.digest === right.digest) return 0;
  if (left.digest === null) return 1;
  if (right.digest === null) return -1;
  return left.digest > right.digest ? -1 : 1;
};

const isSharedRecord = (record: LibrarySyncRecord | undefined): record is LibrarySyncRecord =>
  record !== undefined && record.scope.kind !== "machine";

/** Skills land before the agents that read them, and leave after them. */
const operationRank = (operation: LibrarySyncOperation) =>
  operation.type === "put"
    ? operation.kind === "skill"
      ? 0
      : 1
    : operation.kind === "agent"
      ? 2
      : 3;

/** What to copy and remove so every environment has the newest version of each synced item. */
export function planLibrarySync(environments: ReadonlyArray<LibraryEnvironment>): LibrarySyncPlan {
  const groups = new Map<
    string,
    {
      readonly kind: LibraryItemKind;
      readonly name: string;
      copies: Copy[];
      versions: SharedVersion[];
    }
  >();
  const groupFor = (kind: LibraryItemKind, name: string) => {
    const key = itemKey(kind, name);
    const group = groups.get(key) ?? { kind, name, copies: [], versions: [] };
    groups.set(key, group);
    return group;
  };
  for (const { environmentId, list } of environments) {
    for (const kind of ["skill", "agent"] as const) {
      for (const entry of entriesOf(list, kind)) {
        const group = groupFor(kind, entry.name);
        group.copies.push({ environmentId, entry });
        if (isSharedRecord(entry.sync)) group.versions.push(entry.sync);
      }
    }
    for (const tombstone of list.tombstones) {
      if (tombstone.scope.kind === "machine") continue;
      groupFor(tombstone.kind, tombstone.name).versions.push({
        scope: tombstone.scope,
        updatedAt: tombstone.updatedAt,
        digest: null,
        tombstone,
      });
    }
  }

  const operations: LibrarySyncOperation[] = [];
  const conflicts: LibrarySyncConflict[] = [];

  for (const { kind, name, copies, versions } of groups.values()) {
    const winner = [...versions].sort(compareVersions)[0];
    if (winner === undefined) continue;
    const copyOn = new Map(copies.map((copy) => [copy.environmentId, copy.entry]));
    const targets = environments
      .map(({ environmentId }) => environmentId)
      .filter((environmentId) => libraryScopeIncludes(winner.scope, environmentId));

    if (winner.tombstone !== undefined) {
      for (const environmentId of targets) {
        const entry = copyOn.get(environmentId);
        if (entry === undefined || !isSharedRecord(entry.sync)) continue;
        const target = { environmentId, kind, name };
        if (entry.problem !== undefined) conflicts.push({ ...target, reason: "problem" });
        else if (entry.digest !== entry.sync.digest) {
          conflicts.push({ ...target, reason: "removed" });
        } else {
          operations.push({
            ...target,
            type: "remove",
            expectedDigest: entry.digest,
            tombstone: winner.tombstone,
          });
        }
      }
      continue;
    }

    const digest = winner.digest!;
    const source = copies.find(
      ({ entry }) => entry.digest === digest && entry.problem === undefined,
    );
    for (const environmentId of targets) {
      const entry = copyOn.get(environmentId);
      const target = { environmentId, kind, name };
      if (entry !== undefined) {
        if (entry.problem !== undefined) {
          conflicts.push({ ...target, reason: "problem" });
          continue;
        }
        // Kept to this machine after the winner was saved, so it left the shared set.
        if (entry.sync?.scope.kind === "machine" && entry.sync.updatedAt > winner.updatedAt)
          continue;
        if (entry.digest === digest) {
          const current =
            entry.sync?.digest === digest &&
            entry.sync.updatedAt === winner.updatedAt &&
            entry.sync.scope.kind !== "machine";
          if (current) continue;
        } else if (!isSharedRecord(entry.sync)) {
          conflicts.push({ ...target, reason: "unmanaged" });
          continue;
        } else if (entry.digest !== entry.sync.digest) {
          conflicts.push({ ...target, reason: "edited" });
          continue;
        }
      }
      // No machine online holds the winning files: whoever does brings them when it connects.
      if (source === undefined) continue;
      operations.push({
        ...target,
        type: "put",
        sourceEnvironmentId: source.environmentId,
        digest,
        scope: winner.scope,
        updatedAt: winner.updatedAt,
        expectedDigest: entry?.digest ?? null,
      });
    }
  }

  const skillsAfter = new Map(
    environments.map(({ environmentId, list }) => [
      environmentId,
      new Set(list.skills.map((skill) => skill.name)),
    ]),
  );
  for (const operation of operations) {
    if (operation.kind !== "skill") continue;
    if (operation.type === "put") skillsAfter.get(operation.environmentId)?.add(operation.name);
    else skillsAfter.get(operation.environmentId)?.delete(operation.name);
  }
  const agentsBySource = new Map(
    environments.map(({ environmentId, list }) => [environmentId, list.agents]),
  );
  const ready = operations.filter((operation) => {
    if (operation.type !== "put" || operation.kind !== "agent") return true;
    const agent = agentsBySource
      .get(operation.sourceEnvironmentId)
      ?.find((entry) => entry.name === operation.name);
    const skill = agent?.skills.find(
      (needed) => skillsAfter.get(operation.environmentId)?.has(needed) !== true,
    );
    if (skill === undefined) return true;
    conflicts.push({
      environmentId: operation.environmentId,
      kind: operation.kind,
      name: operation.name,
      reason: "missing-skill",
      skill,
    });
    return false;
  });

  return {
    operations: [...ready].sort((left, right) => operationRank(left) - operationRank(right)),
    conflicts,
  };
}

export interface LibrarySyncClient<E> {
  readonly get: (
    environmentId: EnvironmentId,
    input: LibraryGetInput,
  ) => Effect.Effect<LibraryGetResult, E>;
  readonly put: (environmentId: EnvironmentId, input: LibraryPutInput) => Effect.Effect<unknown, E>;
  readonly remove: (
    environmentId: EnvironmentId,
    input: LibraryRemoveInput,
  ) => Effect.Effect<unknown, E>;
}

/**
 * Runs a plan: one operation at a time on each environment, which keeps skills ahead of their
 * agents, and the environments side by side. A failed or refused operation is skipped, and the
 * next plan sees what is left. Returns the environments it changed.
 */
export const executeLibrarySync = Effect.fn("AgentLibrary.executeSync")(function* <E>(
  operations: ReadonlyArray<LibrarySyncOperation>,
  client: LibrarySyncClient<E>,
) {
  const run = Effect.fnUntraced(function* (operation: LibrarySyncOperation) {
    const { environmentId, kind, name } = operation;
    if (operation.type === "remove") {
      yield* client.remove(environmentId, {
        kind,
        name,
        expectedDigest: operation.expectedDigest,
        tombstone: operation.tombstone,
      });
      return true;
    }
    const { item, digest } = yield* client.get(operation.sourceEnvironmentId, { kind, name });
    if (digest !== operation.digest) return false;
    yield* client.put(environmentId, {
      item,
      scope: operation.scope,
      updatedAt: operation.updatedAt,
      expectedDigest: operation.expectedDigest,
    });
    return true;
  });
  const byEnvironment = groupBy(operations, (operation) => operation.environmentId);
  const changed = yield* Effect.forEach(
    byEnvironment,
    ([environmentId, own]) =>
      Effect.forEach(own, (operation) =>
        run(operation).pipe(Effect.orElseSucceed(() => false)),
      ).pipe(Effect.map((results) => (results.includes(true) ? [environmentId] : []))),
    { concurrency: 4 },
  );
  return changed.flat();
});

export interface LibraryRow {
  readonly kind: LibraryItemKind;
  readonly name: string;
  readonly copies: ReadonlyArray<Copy>;
  /** The most recently saved copy, which edits start from. */
  readonly newest: Copy;
  readonly harnesses: ReadonlyArray<LibraryHarness>;
  /** Null for an item T3 Code has not synced, such as one made by hand. */
  readonly scope: LibrarySyncScope | null;
  /** Environments a planned operation will bring up to date. */
  readonly outdated: ReadonlyArray<EnvironmentId>;
  readonly conflicts: ReadonlyArray<LibrarySyncConflict>;
}

/** Every item of a kind across environments, by name. */
export function libraryRows(
  kind: LibraryItemKind,
  environments: ReadonlyArray<LibraryEnvironment>,
  plan: LibrarySyncPlan,
): ReadonlyArray<LibraryRow> {
  const copiesByName = groupBy(
    environments.flatMap(({ environmentId, list }) =>
      entriesOf(list, kind).map((entry): Copy => ({ environmentId, entry })),
    ),
    (copy) => copy.entry.name,
  );
  return [...copiesByName]
    .map(([name, copies]): LibraryRow => {
      const newest = [...copies].sort((left, right) =>
        (right.entry.sync?.updatedAt ?? "").localeCompare(left.entry.sync?.updatedAt ?? ""),
      )[0]!;
      const isRow = (item: OperationFields) => item.kind === kind && item.name === name;
      return {
        kind,
        name,
        copies,
        newest,
        harnesses: newest.entry.harnesses,
        scope: newest.entry.sync?.scope ?? null,
        outdated: plan.operations.filter(isRow).map((operation) => operation.environmentId),
        conflicts: plan.conflicts.filter(isRow),
      };
    })
    .sort((left, right) => left.name.localeCompare(right.name));
}
