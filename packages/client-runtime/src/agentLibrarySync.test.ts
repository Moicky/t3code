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
  planLibrarySync,
  type LibraryEnvironment,
  type LibrarySyncClient,
} from "./agentLibrarySync.ts";

const A = EnvironmentId.make("a");
const B = EnvironmentId.make("b");
const C = EnvironmentId.make("c");
const ALL: LibrarySyncScope = { kind: "all" };
const T1 = "2026-01-01T00:00:00.000Z";
const T2 = "2026-01-02T00:00:00.000Z";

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
function fakeServers(initial: ReadonlyArray<LibraryEnvironment>) {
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
      store(environmentId, item.kind, entry.name, {
        ...entry,
        sync: { scope, updatedAt: updatedAt!, digest: entry.digest },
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
