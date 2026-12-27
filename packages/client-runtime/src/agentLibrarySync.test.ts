import type {
  LibraryAgentEntry,
  LibraryItem,
  LibraryListResult,
  LibrarySkillEntry,
  LibrarySyncScope,
  LibraryTombstone,
} from "@t3tools/contracts/agentLibrary";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "@effect/vitest";

import {
  executeLibrarySync,
  libraryRows,
  planKeepCopy,
  planLibraryRemoval,
  planLibrarySave,
  planLibrarySync,
  sharedElsewhere,
  type LibraryEnvironment,
  type LibrarySyncClient,
} from "./agentLibrarySync.ts";

const A = EnvironmentId.make("a");
const B = EnvironmentId.make("b");
const C = EnvironmentId.make("c");
const ALL: LibrarySyncScope = { kind: "all" };
const T1 = "2026-01-01T00:00:00.000Z";
const T2 = "2026-01-02T00:00:00.000Z";
const T3 = "2026-01-03T00:00:00.000Z";

const fields = (name: string, digest: string) => ({
  name,
  description: "",
  digest,
  harnesses: [],
});
const synced = (updatedAt: string, digest: string, scope: LibrarySyncScope = ALL) => ({
  sync: { scope, updatedAt, digest },
});
const skill = (
  name: string,
  digest: string,
  rest: Partial<LibrarySkillEntry> = {},
): LibrarySkillEntry => ({ ...fields(name, digest), usedBy: [], ...rest });
const agent = (
  name: string,
  digest: string,
  rest: Partial<LibraryAgentEntry> = {},
): LibraryAgentEntry => ({ ...fields(name, digest), skills: [], ...rest });
const tombstone = (name: string, updatedAt: string): LibraryTombstone => ({
  kind: "skill",
  name,
  scope: ALL,
  updatedAt,
});
const environment = (
  environmentId: EnvironmentId,
  list: Partial<LibraryListResult> = {},
): LibraryEnvironment => ({
  environmentId,
  list: { agents: [], skills: [], tombstones: [], ...list },
});

/** Environments that keep what they are sent, as the server does. */
function fakeServers(
  initial: ReadonlyArray<LibraryEnvironment>,
  normalize = (_environmentId: EnvironmentId, digest: string) => digest,
) {
  const lists = new Map(initial.map(({ environmentId, list }) => [environmentId, list]));
  const log: string[] = [];
  const entryOf = (environmentId: EnvironmentId, kind: "agent" | "skill", name: string) => {
    const list = lists.get(environmentId)!;
    return (kind === "agent" ? list.agents : list.skills).find((entry) => entry.name === name);
  };
  const store = (
    environmentId: EnvironmentId,
    kind: "agent" | "skill",
    name: string,
    entry: LibraryAgentEntry | LibrarySkillEntry | null,
  ) => {
    const list = lists.get(environmentId)!;
    const key = kind === "agent" ? "agents" : "skills";
    const others = list[key].filter((candidate) => candidate.name !== name);
    lists.set(environmentId, { ...list, [key]: entry === null ? others : [...others, entry] });
  };
  const client: LibrarySyncClient<string> = {
    get: (environmentId, { kind, name }) => {
      const entry = entryOf(environmentId, kind, name)!;
      // The fake item carries its digest and skills in place of real files.
      return Effect.succeed({
        digest: entry.digest,
        item: { kind, [kind]: { ...entry } } as unknown as LibraryItem,
      });
    },
    put: (environmentId, { item, scope, updatedAt, expectedDigest }) => {
      const entry = (item.kind === "agent" ? item.agent : item.skill) as unknown as
        | LibraryAgentEntry
        | LibrarySkillEntry;
      if ((entryOf(environmentId, item.kind, entry.name)?.digest ?? null) !== expectedDigest) {
        return Effect.fail("changed");
      }
      log.push(`put ${item.kind} ${entry.name} on ${environmentId}`);
      const digest = normalize(environmentId, entry.digest);
      store(environmentId, item.kind, entry.name, {
        ...entry,
        digest,
        sync: { scope, updatedAt: updatedAt!, digest },
      });
      return Effect.void;
    },
    remove: (environmentId, { kind, name, tombstone: removal }) => {
      log.push(`remove ${kind} ${name} on ${environmentId}`);
      store(environmentId, kind, name, null);
      const list = lists.get(environmentId)!;
      lists.set(environmentId, { ...list, tombstones: [...list.tombstones, removal!] });
      return Effect.void;
    },
  };
  return {
    client,
    log,
    environments: () => [...lists].map(([environmentId, list]) => ({ environmentId, list })),
  };
}

describe("planLibrarySync", () => {
  it.effect(
    "catches up machines that were away, skills before agents, then has nothing to do",
    () =>
      Effect.gen(function* () {
        const servers = fakeServers([
          environment(A, {
            agents: [agent("reviewer", "r2", { skills: ["lint"], ...synced(T2, "r2") })],
            skills: [skill("lint", "l1", synced(T1, "l1"))],
            tombstones: [tombstone("old", T2)],
          }),
          environment(B, {
            agents: [agent("reviewer", "r1", synced(T1, "r1"))],
            skills: [skill("old", "o1", synced(T1, "o1"))],
          }),
          // The same files, never synced: only the record is missing.
          environment(C, { skills: [skill("lint", "l1")] }),
        ]);
        const plan = planLibrarySync(servers.environments());
        expect(plan.conflicts).toEqual([]);
        yield* executeLibrarySync(plan.operations, servers.client);

        expect(servers.log.filter((line) => line.endsWith(" b"))).toEqual([
          "put skill lint on b",
          "put agent reviewer on b",
          "remove skill old on b",
        ]);
        expect(servers.log.filter((line) => line.endsWith(" c"))).toEqual([
          "put skill lint on c",
          "put agent reviewer on c",
        ]);
        expect(planLibrarySync(servers.environments())).toEqual({ operations: [], conflicts: [] });
      }),
  );

  it.effect("keeps going past a refused operation and leaves it for the next plan", () =>
    Effect.gen(function* () {
      const servers = fakeServers([
        environment(A, {
          skills: [skill("one", "1", synced(T1, "1")), skill("two", "2", synced(T1, "2"))],
        }),
        environment(B),
      ]);
      const { operations } = planLibrarySync(servers.environments());
      const changed = yield* executeLibrarySync(
        operations.map((operation) =>
          operation.name === "one" ? { ...operation, expectedDigest: "stale" } : operation,
        ),
        servers.client,
      );
      expect(changed).toEqual([B]);
      expect(planLibrarySync(servers.environments()).operations).toMatchObject([
        { type: "put", name: "one", environmentId: B },
      ]);
    }),
  );

  it("never overwrites, spreads or removes a hand edit", () => {
    const edited = skill("lint", "mine", synced(T1, "l1"));
    const conflictsOf = (environments: ReadonlyArray<LibraryEnvironment>) => {
      const plan = planLibrarySync(environments);
      expect(plan.operations).toEqual([]);
      return plan.conflicts.map(({ environmentId, reason }) => [environmentId, reason]);
    };
    const newer = environment(A, { skills: [skill("lint", "l2", synced(T2, "l2"))] });
    expect(conflictsOf([newer, environment(B, { skills: [edited] })])).toEqual([[B, "edited"]]);
    expect(conflictsOf([newer, environment(B, { skills: [skill("lint", "own")] })])).toEqual([
      [B, "unmanaged"],
    ]);
    // The newest version is itself the edited one, so its original files are nowhere online.
    expect(conflictsOf([environment(A, { skills: [edited] }), environment(B)])).toEqual([
      [A, "edited"],
    ]);
    expect(
      conflictsOf([
        environment(A, { tombstones: [tombstone("lint", T2)] }),
        environment(B, { skills: [edited] }),
      ]),
    ).toEqual([[B, "removed"]]);
    expect(
      conflictsOf([
        newer,
        environment(B, { skills: [skill("lint", "l1", { problem: "Files disagree" })] }),
      ]),
    ).toEqual([[B, "problem"]]);
  });

  it("stays on the chosen machines and leaves private items alone", () => {
    const chosen: LibrarySyncScope = { kind: "selected", environmentIds: [A, B] };
    const machine: LibrarySyncScope = { kind: "machine" };
    const plan = planLibrarySync([
      environment(A, {
        skills: [
          skill("lint", "l1", synced(T1, "l1", chosen)),
          skill("private", "p1", synced(T1, "p1", machine)),
          skill("left", "x1", synced(T2, "x1", machine)),
        ],
      }),
      environment(B, { skills: [skill("left", "x0", synced(T1, "x0"))] }),
      environment(C, { skills: [skill("left", "x0", synced(T1, "x0"))] }),
    ]);
    expect(plan.conflicts).toEqual([]);
    expect(plan.operations).toMatchObject([{ type: "put", name: "lint", environmentId: B }]);
    expect(plan.operations).toHaveLength(1);
  });

  it("prefers an item over its removal at the same time", () => {
    const plan = planLibrarySync([
      environment(A, { tombstones: [tombstone("lint", T1)] }),
      environment(B, { skills: [skill("lint", "l1", synced(T1, "l1"))] }),
    ]);
    expect(plan.operations).toMatchObject([{ type: "put", name: "lint", environmentId: A }]);
  });

  it("holds an agent back until its skills are on the machine", () => {
    const plan = planLibrarySync([
      environment(A, {
        agents: [agent("reviewer", "r1", { skills: ["lint"], ...synced(T1, "r1") })],
        skills: [skill("lint", "l1")],
      }),
      environment(B),
    ]);
    expect(plan.operations).toEqual([]);
    expect(plan.conflicts).toEqual([
      { environmentId: B, kind: "agent", name: "reviewer", reason: "missing-skill", skill: "lint" },
    ]);
  });
});

describe("editing a shared item", () => {
  const PRIVATE: LibrarySyncScope = { kind: "machine" };
  const ONLY_B: LibrarySyncScope = { kind: "selected", environmentIds: [B] };
  const lint = { kind: "skill", name: "lint" } as const;
  const rowOf = (environments: ReadonlyArray<LibraryEnvironment>) =>
    libraryRows("skill", environments, planLibrarySync(environments))[0]!;

  it("keeps one of a machine's separate copies without losing what others hold", () => {
    const NOW = Date.parse(T3);
    const split = (rest: Partial<LibrarySkillEntry>) =>
      skill("lint", "both", { problem: "They differ.", ...rest });
    const v2 = environment(B, { skills: [skill("lint", "l2", synced(T2, "l2"))] });
    for (const entry of [split(synced(T1, "l1")), split({})]) {
      const environments = [environment(A, { skills: [entry] }), v2];
      const row = rowOf(environments);
      const copy = { environmentId: A, entry };
      expect(sharedElsewhere(row, copy)?.environmentId).toBe(B);
      const keep = (digest: string, now = environments) =>
        planKeepCopy(now, row, copy, digest, NOW);
      expect(keep("l2")).toMatchObject({ changed: false, scope: ALL, updatedAt: T2 });
      expect(keep("l1")).toMatchObject({ changed: false, scope: ALL, updatedAt: T3 });
      const v3 = environment(B, { skills: [skill("lint", "l3", synced(T3, "l3"))] });
      expect(keep("l1", [environments[0]!, v3]).changed).toBe(true);
    }
    const alone = split({});
    const before = rowOf([environment(A, { skills: [alone] })]);
    const unshared = { environmentId: A, entry: alone };
    expect(planKeepCopy([], before, unshared, "l1", NOW).changed).toBe(false);
    expect(planKeepCopy([v2], before, unshared, "l1", NOW).changed).toBe(true);

    const own = split(synced(T1, "l1", PRIVATE));
    const row = rowOf([environment(A, { skills: [own] }), v2]);
    const copy = { environmentId: A, entry: own };
    expect(sharedElsewhere(row, copy)).toBeUndefined();
    expect(planKeepCopy([], row, copy, "l1", NOW)).toEqual({
      changed: false,
      scope: PRIVATE,
      leftOut: [],
    });
  });

  it.effect("narrows to one machine for good, whoever was away", () =>
    Effect.gen(function* () {
      const old = (id: EnvironmentId) =>
        environment(id, { skills: [skill("lint", "l1", synced(T1, "l1"))] });
      const before = [old(A), old(B)];
      const plan = planLibrarySave(
        before,
        { ...lint, row: rowOf(before), origin: B, scope: PRIVATE },
        Date.parse(T2),
      );
      expect(plan).toMatchObject({ changed: false, scope: ONLY_B, updatedAt: T2 });
      expect(plan.leftOut.map(({ environmentId }) => environmentId)).toEqual([A]);

      // A was released a little later than B was saved, and C was away.
      const released = environment(A, {
        skills: [skill("lint", "l1", synced("2026-01-03T00:00:00.000Z", "l1", PRIVATE))],
      });
      const saved = environment(B, { skills: [skill("lint", "l2", synced(T2, "l2", ONLY_B))] });
      expect(rowOf([released, saved]).newest).toMatchObject({
        environmentId: B,
        entry: { digest: "l2" },
      });
      const servers = fakeServers([released, saved, old(C)]);
      yield* executeLibrarySync(planLibrarySync(servers.environments()).operations, servers.client);
      expect(servers.log).toEqual(["put skill lint on c"]);
      const withoutB = servers.environments().filter(({ environmentId }) => environmentId !== B);
      expect(planLibrarySync([...withoutB, environment(EnvironmentId.make("d"))])).toEqual({
        operations: [],
        conflicts: [],
      });
    }),
  );

  it("saves after every known version, and not over one it has not seen", () => {
    const FUTURE = "2030-01-01T00:00:00.000Z";
    const seen = [environment(A, { skills: [skill("lint", "l1", synced(FUTURE, "l1"))] })];
    const row = rowOf(seen);
    const edit = { ...lint, row, origin: A, scope: ALL };
    expect(planLibrarySave(seen, edit, Date.parse(T2))).toMatchObject({
      changed: false,
      updatedAt: "2030-01-01T00:00:00.001Z",
    });
    const removal = planLibraryRemoval(seen, row, new Set([A]), Date.parse(T2));
    expect(removal.removals[0]!.input.tombstone?.updatedAt).toBe("2030-01-01T00:00:00.001Z");

    const later = "2031-01-01T00:00:00.000Z";
    const other = environment(B, { skills: [skill("lint", "l2", synced(later, "l2"))] });
    expect(planLibrarySave([...seen, other], edit, Date.parse(T2)).changed).toBe(true);
    // The same files on fewer machines: the edit keeps that choice.
    const chosen: LibrarySyncScope = { kind: "selected", environmentIds: [A, B] };
    const narrowed = environment(B, { skills: [skill("lint", "l1", synced(later, "l1", chosen))] });
    expect(planLibrarySave([...seen, narrowed], edit, Date.parse(T2))).toMatchObject({
      changed: false,
      scope: chosen,
    });
  });

  it("does not remove a skill that an agent still names", () => {
    const used = environment(B, {
      agents: [agent("reviewer", "r1", { skills: ["lint"] })],
      skills: [skill("lint", "l1", { usedBy: ["reviewer"], ...synced(T1, "l1") })],
    });
    const plan = planLibrarySync([environment(A, { tombstones: [tombstone("lint", T2)] }), used]);
    expect(plan.operations).toEqual([]);
    expect(plan.conflicts).toEqual([
      { environmentId: B, ...lint, reason: "in-use", agents: ["reviewer"] },
    ]);
    expect(planLibraryRemoval([used], rowOf([used]), new Set([B]), 0).users).toEqual([
      { environmentId: B, agents: ["reviewer"] },
    ]);
  });

  it.effect("sends one save once when two servers write it differently", () =>
    Effect.gen(function* () {
      const servers = fakeServers(
        [environment(A, { skills: [skill("lint", "l1", synced(T1, "l1"))] }), environment(B)],
        (environmentId, digest) => (environmentId === B ? `${digest}-b` : digest),
      );
      yield* executeLibrarySync(planLibrarySync(servers.environments()).operations, servers.client);
      const { operations, conflicts } = planLibrarySync(servers.environments());
      expect(operations).toEqual([]);
      expect(conflicts).toMatchObject([{ name: "lint", reason: "differs" }]);
    }),
  );
});
