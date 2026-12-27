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
import * as DateTime from "effect/DateTime";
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
   * `removed`: deleted elsewhere, but its files changed here. `differs`: the same save has other
   * files here, as when two server versions write an item differently. `in-use`: deleted
   * elsewhere, but an agent here still names the skill.
   */
  readonly reason:
    | "edited"
    | "unmanaged"
    | "removed"
    | "differs"
    | "problem"
    | "missing-skill"
    | "in-use";
  /** The skill an agent needs first, for `missing-skill`. */
  readonly skill?: string;
  /** The agents that name the skill, for `in-use`. */
  readonly agents?: ReadonlyArray<string>;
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

const libraryScopeIncludes = (scope: LibrarySyncScope, environmentId: EnvironmentId) =>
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

interface LibraryItemGroup {
  readonly kind: LibraryItemKind;
  readonly name: string;
  readonly copies: Copy[];
  /** The newest shared save or removal, or undefined for an item that was never shared. */
  winner: SharedVersion | undefined;
}

function groupLibraryItems(environments: ReadonlyArray<LibraryEnvironment>) {
  const groups = new Map<string, LibraryItemGroup>();
  const groupFor = (kind: LibraryItemKind, name: string) => {
    const key = itemKey(kind, name);
    const group = groups.get(key) ?? { kind, name, copies: [], winner: undefined };
    groups.set(key, group);
    return group;
  };
  const offer = (group: LibraryItemGroup, version: SharedVersion) => {
    if (group.winner === undefined || compareVersions(version, group.winner) < 0) {
      group.winner = version;
    }
  };
  for (const { environmentId, list } of environments) {
    for (const kind of ["skill", "agent"] as const) {
      for (const entry of entriesOf(list, kind)) {
        const group = groupFor(kind, entry.name);
        group.copies.push({ environmentId, entry });
        if (isSharedRecord(entry.sync)) offer(group, entry.sync);
      }
    }
    for (const tombstone of list.tombstones) {
      if (tombstone.scope.kind === "machine") continue;
      const { kind, name, scope, updatedAt } = tombstone;
      offer(groupFor(kind, name), { scope, updatedAt, digest: null, tombstone });
    }
  }
  return groups;
}

/** Kept to its machine after the shared version was saved, so it left the shared set. */
const leftSharedSet = ({ sync }: LibraryEntry, version: Pick<SharedVersion, "updatedAt">) =>
  sync?.scope.kind === "machine" && sync.updatedAt > version.updatedAt;

/** What to copy and remove so every environment has the newest version of each synced item. */
export function planLibrarySync(environments: ReadonlyArray<LibraryEnvironment>): LibrarySyncPlan {
  const operations: LibrarySyncOperation[] = [];
  const conflicts: LibrarySyncConflict[] = [];

  for (const { kind, name, copies, winner } of groupLibraryItems(environments).values()) {
    if (winner === undefined) continue;
    const copyOn = new Map(copies.map((copy) => [copy.environmentId, copy.entry]));
    const targets = environments
      .map(({ environmentId }) => environmentId)
      .filter((environmentId) => libraryScopeIncludes(winner.scope, environmentId));

    // A machine that was away when the item was narrowed still has the old record, which would
    // spread again once the newer one is offline.
    for (const { environmentId, entry } of copies) {
      if (libraryScopeIncludes(winner.scope, environmentId) || entry.problem !== undefined)
        continue;
      if (!isSharedRecord(entry.sync) || entry.sync.updatedAt >= winner.updatedAt) continue;
      operations.push({
        environmentId,
        kind,
        name,
        type: "put",
        sourceEnvironmentId: environmentId,
        digest: entry.digest,
        scope: { kind: "machine" },
        updatedAt: winner.updatedAt,
        expectedDigest: entry.digest,
      });
    }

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
        if (leftSharedSet(entry, winner)) continue;
        if (entry.digest === digest) {
          // Nothing is sent twice for one save, whatever digest the machine then reports.
          if (isSharedRecord(entry.sync) && entry.sync.updatedAt === winner.updatedAt) continue;
        } else if (!isSharedRecord(entry.sync)) {
          conflicts.push({ ...target, reason: "unmanaged" });
          continue;
        } else if (entry.digest !== entry.sync.digest) {
          conflicts.push({ ...target, reason: "edited" });
          continue;
        } else if (entry.sync.updatedAt === winner.updatedAt) {
          conflicts.push({ ...target, reason: "differs" });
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

  const agentsOn = new Map(
    environments.map(({ environmentId, list }) => [environmentId, list.agents]),
  );
  const agentsAfter = (environmentId: EnvironmentId) => {
    const changes = new Map(
      operations
        .filter(
          (operation) => operation.kind === "agent" && operation.environmentId === environmentId,
        )
        .map((operation) => [operation.name, operation]),
    );
    const kept = (agentsOn.get(environmentId) ?? []).filter(({ name }) => !changes.has(name));
    const written = [...changes.values()].flatMap((change) =>
      change.type === "put"
        ? (agentsOn.get(change.sourceEnvironmentId) ?? []).filter(
            ({ name }) => name === change.name,
          )
        : [],
    );
    return [...kept, ...written];
  };
  const allowed = operations.filter((operation) => {
    if (operation.type !== "remove" || operation.kind !== "skill") return true;
    const { environmentId, kind, name } = operation;
    const agents = agentsAfter(environmentId)
      .filter(({ skills }) => skills.includes(name))
      .map((agent) => agent.name);
    if (agents.length === 0) return true;
    conflicts.push({ environmentId, kind, name, reason: "in-use", agents });
    return false;
  });

  const skillsAfter = new Map(
    environments.map(({ environmentId, list }) => [
      environmentId,
      new Set(list.skills.map((skill) => skill.name)),
    ]),
  );
  for (const operation of allowed) {
    if (operation.kind !== "skill") continue;
    if (operation.type === "put") skillsAfter.get(operation.environmentId)?.add(operation.name);
    else skillsAfter.get(operation.environmentId)?.delete(operation.name);
  }
  const ready = allowed.filter((operation) => {
    if (operation.type !== "put" || operation.kind !== "agent") return true;
    // Its files are already there: only its record changes.
    if (operation.sourceEnvironmentId === operation.environmentId) return true;
    const agent = agentsOn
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
  /** The copy edits start from: the newest shared one, or else the newest private one. */
  readonly newest: Copy;
  readonly harnesses: ReadonlyArray<LibraryHarness>;
  /** Null for an item T3 Code has not synced, such as one made by hand. */
  readonly scope: LibrarySyncScope | null;
  /** The newest shared save or removal, or null for an item that was never shared. */
  readonly version: Pick<SharedVersion, "updatedAt" | "digest"> | null;
  /** Environments a planned operation will bring up to date. */
  readonly outdated: ReadonlyArray<EnvironmentId>;
  readonly conflicts: ReadonlyArray<LibrarySyncConflict>;
}

/** Shared copies first: a machine left out of an item keeps an old copy with a newer record. */
const compareCopies = ({ entry: left }: Copy, { entry: right }: Copy) => {
  const shared = Number(isSharedRecord(right.sync)) - Number(isSharedRecord(left.sync));
  if (shared !== 0) return shared;
  if (left.sync === undefined || right.sync === undefined) {
    return Number(right.sync !== undefined) - Number(left.sync !== undefined);
  }
  return compareVersions(left.sync, right.sync);
};

/** Every item of a kind across environments, by name. */
export function libraryRows(
  kind: LibraryItemKind,
  environments: ReadonlyArray<LibraryEnvironment>,
  plan: LibrarySyncPlan,
): ReadonlyArray<LibraryRow> {
  return [...groupLibraryItems(environments).values()]
    .filter((group) => group.kind === kind && group.copies.length > 0)
    .map(({ name, copies, winner }): LibraryRow => {
      const newest = [...copies].sort(compareCopies)[0]!;
      const isRow = (item: OperationFields) => item.kind === kind && item.name === name;
      return {
        kind,
        name,
        copies,
        newest,
        harnesses: newest.entry.harnesses,
        scope: newest.entry.sync?.scope ?? null,
        version: winner ? { updatedAt: winner.updatedAt, digest: winner.digest } : null,
        outdated: plan.operations.filter(isRow).map((operation) => operation.environmentId),
        conflicts: plan.conflicts.filter(isRow),
      };
    })
    .sort((left, right) => left.name.localeCompare(right.name));
}

type LibraryItemId = Pick<LibraryRow, "kind" | "name">;

/** Someone saved or removed the item after `row` was read, and this machine may not have it yet. */
const changedSince = (row: LibraryRow | null, winner: SharedVersion | undefined) =>
  winner !== undefined &&
  (row === null
    ? winner.digest !== null
    : winner.updatedAt > (row.version?.updatedAt ?? "") &&
      winner.digest !== (row.version?.digest ?? null));

/** Now, or just after the newest known version when a machine with a faster clock saved it. */
const editTime = (
  now: number,
  ...versions: ReadonlyArray<{ updatedAt: string } | null | undefined>
) =>
  DateTime.formatIso(
    DateTime.makeUnsafe(
      Math.max(now, ...versions.map((version) => Date.parse(version?.updatedAt ?? "") + 1 || 0)),
    ),
  );

const sameScope = (left: LibrarySyncScope, right: LibrarySyncScope) =>
  left.kind === "selected" && right.kind === "selected"
    ? left.environmentIds.length === right.environmentIds.length &&
      left.environmentIds.every((id) => right.environmentIds.includes(id))
    : left.kind === right.kind;

/**
 * How to save an edit made on `origin`. `row` is the item as it was when the edit began, or null
 * for a new one, and `environments` is what the machines hold now.
 */
export function planLibrarySave(
  environments: ReadonlyArray<LibraryEnvironment>,
  edit: LibraryItemId & {
    readonly row: LibraryRow | null;
    readonly origin: EnvironmentId;
    readonly scope: LibrarySyncScope;
  },
  now: number,
) {
  const { row, origin, kind, name } = edit;
  const { copies = [], winner } = groupLibraryItems(environments).get(itemKey(kind, name)) ?? {};
  // A private record has no say over older shared ones, so a shared item stays shared with itself.
  const chosen: LibrarySyncScope =
    edit.scope.kind === "machine" && (winner !== undefined || (row?.version ?? null) !== null)
      ? { kind: "selected", environmentIds: [origin] }
      : edit.scope;
  // Machines another client chose since then stay chosen, unless this edit chose others itself.
  const untouched = row?.scope != null && winner !== undefined && sameScope(chosen, row.scope);
  const scope: LibrarySyncScope = !untouched
    ? chosen
    : libraryScopeIncludes(winner.scope, origin)
      ? winner.scope
      : { kind: "machine" };
  return {
    changed: changedSince(row, winner),
    scope,
    updatedAt: editTime(now, winner, row?.version, ...copies.map(({ entry }) => entry.sync)),
    /** Copies that become private, or their old record would keep spreading what they hold. */
    leftOut:
      scope.kind === "machine"
        ? []
        : copies.filter(
            ({ environmentId, entry }) =>
              environmentId !== origin &&
              isSharedRecord(entry.sync) &&
              !libraryScopeIncludes(scope, environmentId),
          ),
  };
}

/** The copies a conflict is between: those that should be the same and can be written. */
export function comparableCopies(row: LibraryRow, writable: ReadonlySet<EnvironmentId>) {
  const { sync } = row.newest.entry;
  if (!isSharedRecord(sync)) return [];
  return row.copies.filter(
    ({ environmentId, entry }) =>
      writable.has(environmentId) &&
      entry.problem === undefined &&
      libraryScopeIncludes(sync.scope, environmentId) &&
      !leftSharedSet(entry, sync),
  );
}

/** A skill's separate folders on one machine, when they hold different files. */
export const differingCopies = (entry: LibraryEntry) =>
  "copies" in entry && entry.problem !== undefined ? (entry.copies ?? []) : [];

/** The scope of the version a machine shares with others, or null for a copy of its own. */
const sharedScope = ({ scope, version }: LibraryRow, { environmentId, entry }: Copy) =>
  version !== null &&
  scope !== null &&
  entry.sync?.scope.kind !== "machine" &&
  libraryScopeIncludes(scope, environmentId)
    ? scope
    : null;

/** A machine with the shared version, which those separate folders may be replaced by as well. */
export const sharedElsewhere = (row: LibraryRow, copy: Copy) =>
  sharedScope(row, copy) === null
    ? undefined
    : row.copies.find(
        ({ entry }) => entry.digest === row.version?.digest && entry.problem === undefined,
      );

/** How to save the version that replaces those folders. The one already shared is no new edit. */
export function planKeepCopy(
  environments: ReadonlyArray<LibraryEnvironment>,
  row: LibraryRow,
  copy: Copy,
  digest: string,
  now: number,
): Omit<ReturnType<typeof planLibrarySave>, "updatedAt"> & { readonly updatedAt?: string } {
  const scope = sharedScope(row, copy);
  const { kind, name, version } = row;
  if (scope === null) {
    const { winner } = groupLibraryItems(environments).get(itemKey(kind, name)) ?? {};
    const isPrivate = copy.entry.sync?.scope.kind === "machine";
    return {
      changed: !isPrivate && changedSince(row, winner),
      scope: { kind: "machine" },
      leftOut: [],
    };
  }
  const plan = planLibrarySave(
    environments,
    { kind, name, row, origin: copy.environmentId, scope },
    now,
  );
  return version?.digest === digest ? { ...plan, updatedAt: version.updatedAt, leftOut: [] } : plan;
}

/** How to remove an item from the machines this client may change. */
export function planLibraryRemoval(
  environments: ReadonlyArray<LibraryEnvironment>,
  row: LibraryRow,
  writable: ReadonlySet<EnvironmentId>,
  now: number,
) {
  const { kind, name } = row;
  const { copies = [], winner } = groupLibraryItems(environments).get(itemKey(kind, name)) ?? {};
  const updatedAt = editTime(now, winner, row.version);
  return {
    changed: changedSince(row, winner),
    /** Agents that name the skill. It has to come off them before any copy goes. */
    users: copies.flatMap(({ environmentId, entry }) =>
      "usedBy" in entry && entry.usedBy.length > 0 ? [{ environmentId, agents: entry.usedBy }] : [],
    ),
    removals: row.copies
      .filter(({ environmentId }) => writable.has(environmentId))
      .map(({ environmentId, entry }) => {
        const current = copies.find((copy) => copy.environmentId === environmentId)?.entry ?? entry;
        const input: LibraryRemoveInput = {
          kind,
          name,
          expectedDigest: entry.digest,
          ...(isSharedRecord(current.sync)
            ? { tombstone: { kind, name, scope: (winner ?? current.sync).scope, updatedAt } }
            : {}),
        };
        return { environmentId, input };
      }),
  };
}
