// oxlint-disable-next-line effecttsgo/node-builtin-import -- Spells out the digest other versions compute.
import * as NodeCrypto from "node:crypto";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { LibraryAgent, LibraryHarness, LibrarySkill } from "@t3tools/contracts/agentLibrary";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as AgentLibrary from "./AgentLibrary.ts";
import { GitHubUrl } from "./skillSource.ts";

const ALL: ReadonlyArray<LibraryHarness> = ["claude", "codex", "antigravity"];
const everywhere = { kind: "all" } as const;
const base64 = (text: string) => Buffer.from(text).toString("base64");

const thread = (driverKind: string, instanceId = driverKind) => ({
  driverKind,
  instanceId: ProviderInstanceId.make(instanceId),
});

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Real, because macOS reaches its temp folder through a link and agents are told real paths.
  const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-library-" }));
  const at = (file: string) => path.join(home, file);
  const write = Effect.fnUntraced(function* (file: string, text: string) {
    yield* fs.makeDirectory(path.dirname(at(file)), { recursive: true });
    yield* fs.writeFileString(at(file), text);
  });
  const layer = AgentLibrary.layer.pipe(
    Layer.provide(ProviderRegistry.layerEmpty),
    Layer.provide(
      ServerSettings.layerTest({
        providerInstances: {
          [ProviderInstanceId.make("codex")]: { driver: ProviderDriverKind.make("codex") },
          [ProviderInstanceId.make("claudeAgent")]: {
            driver: ProviderDriverKind.make("claudeAgent"),
          },
          [ProviderInstanceId.make("claude_work")]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
            config: { homePath: at(".claude-work") },
          },
        },
      }),
    ),
    Layer.provide(ServerConfig.layerTest(home, at("t3"))),
    Layer.provide(VcsProcess.layer),
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(HostProcess.HomeDirectory, home),
        Layer.succeed(HostProcess.Environment, {}),
        Layer.succeed(GitHubUrl, `file://${at("github")}`),
      ),
    ),
  );
  const start = AgentLibrary.AgentLibrary.pipe(Effect.provide(layer));
  const library = yield* start;
  return {
    fs,
    start,
    library,
    at,
    write,
    read: (file: string) => fs.readFileString(at(file)),
    exists: (file: string) => fs.exists(at(file)),
    putSkill: (
      skill: Partial<LibrarySkill> & Pick<LibrarySkill, "harnesses">,
      expectedDigest: string | null,
    ) =>
      library.put({
        item: {
          kind: "skill",
          skill: {
            name: "review",
            files: [
              { path: "SKILL.md", contentBase64: base64("---\nname: review\n---\nLook.\n") },
              { path: "bin/run.sh", contentBase64: base64("#!/bin/sh\n") },
            ],
            ...skill,
          },
        },
        scope: everywhere,
        expectedDigest,
      }),
    putAgent: (agent: Partial<LibraryAgent>, expectedDigest: string | null) =>
      library.put({
        item: {
          kind: "agent",
          agent: {
            name: "critic",
            description: "Reviews",
            prompt: "Be kind.",
            skills: [],
            ...agent,
          },
        },
        scope: everywhere,
        expectedDigest,
      }),
  };
});

it.layer(NodeServices.layer)("AgentLibrary", (it) => {
  it.effect("keeps fields it does not model in all three formats, and refuses a stale edit", () =>
    Effect.gen(function* () {
      const { library, write, read, exists } = yield* setup;
      yield* write(
        ".claude/agents/team/reviewer.md",
        "---\nname: critic\ndescription: Reviews: strictly\ntools: Read, Bash(git log:*, git show)\nhooks:\n  Stop:\n    - matcher: x\n---\n\nBe kind.\n",
      );
      yield* write(
        ".codex/agents/critic.toml",
        'name = "critic"\ndescription = "Reviews: strictly"\ndeveloper_instructions = "Be kind."\nmodel_reasoning_effort = "high"\nsandbox_mode = "read-only"\n\n[mcp_servers.docs]\nurl = "https://docs.example"\n',
      );
      yield* write(
        ".gemini/config/agents/critic/agent.md",
        '---\nname: critic\ndescription: "Reviews: strictly"\ntemperature: 0.5\n---\nBe kind.\n',
      );
      yield* write(".claude/agents/README.md", "# Notes\n");

      const { item, digest } = yield* library.get({ kind: "agent", name: "critic" });
      assert(item.kind === "agent");
      assert.deepStrictEqual(item.agent.claude?.tools, ["Read", "Bash(git log:*, git show)"]);
      assert.strictEqual(item.agent.codex?.effort, "high");

      const prompt = "Be thorough.\n\nUse '''fences''' and \"quotes\" \\ too.";
      const edit = {
        item: { kind: "agent" as const, agent: { ...item.agent, prompt } },
        scope: everywhere,
        expectedDigest: digest,
      };
      const saved = yield* library.put(edit);
      const again = yield* library.get({ kind: "agent", name: "critic" });
      assert.deepStrictEqual(again, {
        item: { kind: "agent", agent: { ...item.agent, prompt } },
        digest: saved.digest,
      });
      assert.include(yield* read(".claude/agents/team/reviewer.md"), "matcher: x");
      assert.include(yield* read(".claude-work/agents/critic.md"), "matcher: x");
      assert.include(yield* read(".codex/agents/critic.toml"), "[mcp_servers.docs]");
      assert.include(yield* read(".gemini/config/agents/critic/agent.md"), "temperature: 0.5");
      assert.isFalse(yield* exists(".claude/agents/critic.md"));

      const stale = yield* Effect.flip(
        library.put({ ...edit, item: { kind: "agent", agent: { ...item.agent, prompt: "Old" } } }),
      );
      assert.strictEqual(stale.reason, "changed");
      assert.include(yield* read(".codex/agents/critic.toml"), "Be thorough.");

      // Files edited apart from each other are shown, never overwritten.
      yield* write(".codex/agents/critic.toml", 'name = "critic"\ndescription = "Other"\n');
      const [entry] = (yield* library.list).agents;
      assert.include(entry?.problem ?? "", "different description");
      const refused = yield* Effect.flip(
        library.put({ ...edit, expectedDigest: entry?.digest ?? "" }),
      );
      assert.strictEqual(refused.reason, "read-only");
    }),
  );

  it.effect("moves a skill as its harnesses change and tells its agents where it went", () =>
    Effect.gen(function* () {
      const { fs, library, at, write, read, exists, putSkill, putAgent } = yield* setup;
      yield* write(".claude/skills/review/SKILL.md", "---\nname: review\n---\nLook.\n");
      yield* write(".claude/skills/review/bin/run.sh", "#!/bin/sh\n");
      yield* fs.chmod(at(".claude/skills/review/bin/run.sh"), 0o755);
      yield* fs.chmod(at(".claude/skills/review/SKILL.md"), 0o600);
      const [found] = (yield* library.list).skills;
      assert.deepStrictEqual(found?.harnesses, ["claude"]);
      yield* putAgent({ skills: ["review"], claude: {}, codex: {} }, null);
      const pathIn = (folder: string) => `- ${at(`${folder}/review/SKILL.md`)}\n`;
      assert.include(yield* read(".claude/agents/critic.md"), pathIn(".claude/skills"));

      const all = yield* putSkill({ harnesses: ALL }, found?.digest ?? "");
      for (const link of [".claude", ".claude-work", ".gemini/config"]) {
        assert.strictEqual(
          yield* fs.readLink(at(`${link}/skills/review`)),
          at(".agents/skills/review"),
        );
      }
      assert.include(yield* read(".claude/agents/critic.md"), pathIn(".agents/skills"));
      assert.include(yield* read(".codex/agents/critic.toml"), pathIn(".agents/skills"));
      const script = yield* fs.stat(at(".agents/skills/review/bin/run.sh"));
      assert.notStrictEqual(script.mode & 0o111, 0);
      const manifest = yield* fs.stat(at(".agents/skills/review/SKILL.md"));
      assert.strictEqual(manifest.mode & 0o777, 0o600);

      const none = yield* putSkill({ harnesses: [] }, all.digest);
      assert.isFalse(yield* exists(".agents/skills/review"));
      assert.deepStrictEqual(yield* fs.readDirectory(at(".claude/skills")), []);
      assert.include(yield* read(".codex/agents/critic.toml"), pathIn(".agents/skills-store"));

      const codex = yield* putSkill({ harnesses: ["codex"] }, none.digest);
      assert.strictEqual(
        yield* fs.readLink(at(".codex/skills/review")),
        at(".agents/skills-store/review"),
      );
      const back = yield* putSkill({ harnesses: ALL }, codex.digest);
      assert.strictEqual(back.digest, all.digest);
      assert.isFalse(yield* exists(".codex/skills/review"));
      assert.isFalse(yield* exists(".agents/skills-store/review"));

      const agent = yield* library.get({ kind: "agent", name: "critic" });
      assert(agent.item.kind === "agent");
      assert.strictEqual(agent.item.agent.prompt, "Be kind.");
      const run = yield* library.resolveForThread({ ...thread("codex"), name: "critic" });
      assert.include(run.prompt, pathIn(".agents/skills"));
      const absent = yield* Effect.flip(
        library.resolveForThread({ ...thread("antigravity"), name: "critic" }),
      );
      assert.strictEqual(absent.reason, "not-found");
      assert.include(absent.message, "Antigravity");
    }),
  );

  it.effect("puts everything back when a move fails halfway", () =>
    Effect.gen(function* () {
      const { fs, library, at, write, exists, putSkill } = yield* setup;
      yield* write(".codex/skills/review/SKILL.md", "Look.\n");
      // Nothing can be made at a broken link, so Antigravity's link fails after the skill has moved.
      yield* write(".gemini/config/skills.json", "{}");
      yield* fs.symlink(at("gone/skills"), at(".gemini/config/skills"));
      const before = yield* library.get({ kind: "skill", name: "review" });
      const failed = yield* Effect.flip(putSkill({ harnesses: ALL }, before.digest));
      assert.strictEqual(failed.reason, "io");
      assert.deepStrictEqual(yield* library.get({ kind: "skill", name: "review" }), before);
      assert.isFalse(yield* exists(".agents/skills/review"));
      assert.deepStrictEqual(yield* fs.readDirectory(at(".codex/skills")), ["review"]);
      assert.isFalse(yield* exists("t3/userdata/agent-library.json"));
    }),
  );

  it.effect("never writes or reads outside a skill's folder", () =>
    Effect.gen(function* () {
      const { fs, library, at, write, exists, putSkill } = yield* setup;
      for (const path of [
        "../evil",
        "/tmp/evil",
        "a/../../evil",
        "a\\..\\evil",
        "C:evil",
        ".git/x",
      ]) {
        const files = ["SKILL.md", path].map((file) => ({
          path: file,
          contentBase64: base64("x"),
        }));
        const refused = yield* Effect.flip(putSkill({ files, harnesses: ["claude"] }, null));
        assert.strictEqual(refused.reason, "invalid", path);
      }
      assert.isFalse(yield* exists(".agents"));

      yield* write("secret.txt", "secret");
      yield* write(".claude/skills/leaky/SKILL.md", "Look.\n");
      yield* write(".claude/skills/fine/SKILL.md", "Look.\n");
      yield* fs.symlink(at("secret.txt"), at(".claude/skills/leaky/notes.txt"));
      const { skills } = yield* library.list;
      assert.deepStrictEqual(
        skills.map(({ name, problem }) => [name, problem]),
        [
          ["fine", undefined],
          ["leaky", "notes.txt links outside the skill's folder."],
        ],
      );

      // A link the user made to their own folder is taken away; the folder is not.
      yield* write("work/mine/SKILL.md", "Look.\n");
      yield* fs.symlink(at("work/mine"), at(".claude/skills/mine"));
      const { digest } = yield* library.get({ kind: "skill", name: "mine" });
      yield* library.remove({ kind: "skill", name: "mine", expectedDigest: digest });
      assert.isFalse(yield* exists(".claude/skills/mine"));
      assert.isTrue(yield* exists("work/mine/SKILL.md"));
    }),
  );

  it.effect("deletes a skill of any size or state, but no Git checkout", () =>
    Effect.gen(function* () {
      const { fs, library, at, write, exists } = yield* setup;
      yield* write(".agents/skills/huge/SKILL.md", "Look.\n");
      yield* fs.writeFile(at(".agents/skills/huge/model.bin"), new Uint8Array(6 * 1024 * 1024));
      yield* write(".claude/skills/odd/SKILL.md", "Look.\n");
      yield* fs.symlink(at("nowhere"), at(".claude/skills/odd/gone.md"));
      yield* write(".claude/skills/locked/SKILL.md", "Look.\n");
      yield* fs.chmod(at(".claude/skills/locked/SKILL.md"), 0);
      yield* write(".claude/skills/nested/SKILL.md", "Look.\n");
      yield* write(".claude/skills/nested/vendor/.git/HEAD", "ref: refs/heads/main\n");
      yield* write(".claude/skills/split/SKILL.md", "One.\n");
      yield* write(".codex/skills/split/SKILL.md", "Two.\n");
      yield* write(".claude/skills/mine/SKILL.md", "Look.\n");
      yield* write(".claude/skills/mine/.git/HEAD", "ref: refs/heads/main\n");
      const { skills } = yield* library.list;
      assert.deepStrictEqual(
        skills.map(({ name, problem }) => [name, problem !== undefined]),
        [
          ["huge", false],
          ["locked", true],
          ["mine", true],
          ["nested", true],
          ["odd", true],
          ["split", true],
        ],
      );
      for (const { name, digest } of skills) {
        const removal = library.remove({ kind: "skill", name, expectedDigest: digest });
        if (name === "mine") assert.strictEqual((yield* Effect.flip(removal)).reason, "read-only");
        else yield* removal;
      }
      assert.deepStrictEqual(
        (yield* library.list).skills.map(({ name }) => name),
        ["mine"],
      );
      assert.isFalse(yield* exists(".codex/skills/split"));
      assert.isTrue(yield* exists(".claude/skills/mine/.git/HEAD"));
    }),
  );

  it.effect("makes separate copies one, choosing between them only when they differ", () =>
    Effect.gen(function* () {
      const { fs, library, at, write, read, putSkill } = yield* setup;
      const places = [".agents/skills/review", ".claude/skills/review", ".codex/skills/review"];
      for (const place of places) yield* write(`${place}/SKILL.md`, "Same.\n");
      const entryOf = Effect.map(library.list, ({ skills }) => skills[0]!);
      yield* fs.chmod(at(".claude/skills/review/SKILL.md"), 0o600);
      const same = yield* entryOf;
      assert.isUndefined(same.problem);
      assert.strictEqual(same.copies?.length, 3);
      // Machines on other versions compare this digest, so its form cannot change.
      assert.strictEqual(
        same.digest,
        NodeCrypto.createHash("sha256")
          .update(
            `{"files":[{"contentBase64":"${base64("Same.\n")}","path":"SKILL.md"}],"harnesses":["claude","codex"],"kind":"skill","name":"review"}`,
          )
          .digest("hex"),
      );

      yield* write(".claude/skills/review/SKILL.md", "Mine.\n");
      const split = yield* entryOf;
      assert.include(split.problem ?? "", "they differ");
      const chosen = split.copies?.find(({ folder }) => folder.includes(".claude"));
      const stale = yield* Effect.flip(putSkill({ harnesses: split.harnesses }, same.digest));
      assert.strictEqual(stale.reason, "changed");
      const { item } = yield* library.get({
        kind: "skill",
        name: "review",
        copy: chosen?.folder ?? "",
      });
      assert(item.kind === "skill");
      const kept = yield* library.put({
        item,
        scope: { kind: "machine" },
        expectedDigest: split.digest,
      });
      assert.strictEqual(kept.digest, chosen?.digest);
      const { problem, copies, digest } = yield* entryOf;
      assert.deepStrictEqual([problem, copies, digest], [undefined, undefined, kept.digest]);
      assert.strictEqual(yield* read(".agents/skills/review/SKILL.md"), "Mine.\n");
      assert.strictEqual(
        yield* fs.realPath(at(".claude/skills/review")),
        at(".agents/skills/review"),
      );
      const { mode } = yield* fs.stat(at(".agents/skills/review/SKILL.md"));
      assert.strictEqual(mode & 0o777, 0o600);

      yield* write(".codex/skills/review/SKILL.md", "Mine.\n");
      assert.strictEqual((yield* entryOf).copies?.length, 2);
      yield* library.put({ item, scope: { kind: "machine" }, expectedDigest: kept.digest });
      assert.isUndefined((yield* entryOf).copies);
    }),
  );

  it.effect("remembers a removal until a newer edit brings the item back", () =>
    Effect.gen(function* () {
      const { library, exists, putSkill, putAgent } = yield* setup;
      const skill = yield* putSkill({ harnesses: ALL }, null);
      const agent = yield* putAgent({ skills: ["review"], codex: {} }, null);
      const removeSkill = { kind: "skill", name: "review", expectedDigest: skill.digest } as const;
      const used = yield* Effect.flip(library.remove(removeSkill));
      assert.include(used.message, "critic");

      yield* library.remove({ kind: "agent", name: "critic", expectedDigest: agent.digest });
      assert.isFalse(yield* exists(".codex/agents/critic.toml"));
      yield* library.remove(removeSkill);
      assert.isFalse(yield* exists(".agents/skills/review"));
      const { skills, tombstones } = yield* library.list;
      assert.deepStrictEqual(skills, []);
      assert.deepStrictEqual(tombstones.map(({ kind }) => kind).sort(), ["agent", "skill"]);

      const item = {
        kind: "agent" as const,
        agent: { name: "critic", description: "Reviews", prompt: "", skills: [], codex: {} },
      };
      const old = yield* Effect.flip(
        library.put({
          item,
          scope: everywhere,
          expectedDigest: null,
          updatedAt: agent.sync.updatedAt,
        }),
      );
      assert.strictEqual(old.reason, "changed");
      yield* library.put({ item, scope: everywhere, expectedDigest: null });
      assert.deepStrictEqual(
        (yield* library.list).tombstones.map(({ kind }) => kind),
        ["skill"],
      );
    }),
  );

  it.effect("runs an agent from its instance's own folder and fills the homes that lack it", () =>
    Effect.gen(function* () {
      const { library, write, exists } = yield* setup;
      const text = "---\nname: critic\ndescription: Reviews # why\n---\n\nBe kind.\n";
      yield* write(".claude/agents/critic.md", text);
      const onWork = { ...thread("claudeAgent", "claude_work"), name: "critic" };
      const main = yield* library.resolveForThread({ ...thread("claudeAgent"), name: "critic" });
      assert.strictEqual(main.prompt, "Be kind.");
      assert.strictEqual(
        (yield* Effect.flip(library.resolveForThread(onWork))).reason,
        "not-found",
      );

      const { item, digest } = yield* library.get({ kind: "agent", name: "critic" });
      const saved = yield* library.put({ item, scope: everywhere, expectedDigest: digest });
      assert.strictEqual(saved.digest, digest);
      assert.isTrue(yield* exists(".claude-work/agents/critic.md"));
      assert.strictEqual((yield* library.resolveForThread(onWork)).prompt, "Be kind.");

      const older = { updatedAt: "1960-01-01T00:00:00.000Z", scope: everywhere };
      const stalePut = yield* Effect.flip(library.put({ item, ...older, expectedDigest: digest }));
      assert.strictEqual(stalePut.reason, "changed");
      const named = { kind: "agent", name: "critic" } as const;
      const staleRemove = yield* Effect.flip(
        library.remove({ ...named, expectedDigest: digest, tombstone: { ...named, ...older } }),
      );
      assert.strictEqual(staleRemove.reason, "changed");
    }),
  );

  it.effect("leaves agents behind a link alone, but not when the whole folder is one", () =>
    Effect.gen(function* () {
      const { fs, library, at, write, read, exists, putAgent } = yield* setup;
      const text = "---\nname: theirs\ndescription: Theirs\n---\n\nHi.\n";
      yield* write("team/theirs.md", text);
      yield* write("dotfiles/agents/keep.txt", "");
      yield* write(".claude/settings.json", "{}");
      yield* fs.symlink(at("dotfiles/agents"), at(".claude/agents"));
      yield* fs.symlink(at("team"), at(".claude/agents/team"));
      const [entry] = (yield* library.list).agents;
      assert.include(entry?.problem ?? "", "link to a file outside");
      const target = { name: "theirs", expectedDigest: entry?.digest ?? "" };
      const refused = yield* Effect.flip(library.remove({ kind: "agent", ...target }));
      assert.strictEqual(refused.reason, "read-only");
      const edit = yield* Effect.flip(
        putAgent({ name: "theirs", claude: {} }, target.expectedDigest),
      );
      assert.strictEqual(edit.reason, "read-only");
      assert.strictEqual(yield* read("team/theirs.md"), text);

      yield* putAgent({ claude: {} }, null);
      assert.isTrue(yield* exists("dotfiles/agents/critic.md"));
    }),
  );

  it.effect("rewrites only what an edit changes in an agent's files", () =>
    Effect.gen(function* () {
      const { library, write, read, putSkill } = yield* setup;
      const skill = yield* putSkill({ harnesses: [] }, null);
      const yaml = (model: string) =>
        `---\n# Mine\nname: critic\ndescription: "Reviews"\nbudget: 12345678901234567890\ntools: Read, Grep\nmodel: ${model} # fast\n---\n\nBe kind.\n`;
      const toml = (model: string) =>
        `# Mine\nname = "critic"\ndescription = "Reviews"\ndeveloper_instructions = """\nBe kind."""\nmodel = "${model}"\nratio = 1.0 # exact\n\n[mcp_servers.docs] # docs\nurl = "https://docs.example"\n`;
      yield* write(".claude/agents/critic.md", yaml("opus"));
      yield* write(".codex/agents/critic.toml", toml("one"));
      const { item, digest } = yield* library.get({ kind: "agent", name: "critic" });
      assert(item.kind === "agent");
      const { claude, codex } = item.agent;
      const agent = {
        ...item.agent,
        claude: { ...claude, model: "sonnet" },
        codex: { ...codex, model: "two" },
      };
      const put = (next: LibraryAgent, expectedDigest: string) =>
        library.put({ item: { kind: "agent", agent: next }, scope: everywhere, expectedDigest });
      const saved = yield* put(agent, digest);
      assert.strictEqual(yield* read(".claude/agents/critic.md"), yaml("sonnet"));
      assert.strictEqual(yield* read(".claude-work/agents/critic.md"), yaml("sonnet"));
      assert.strictEqual(yield* read(".codex/agents/critic.toml"), toml("two"));

      yield* put({ ...agent, skills: ["review"] }, saved.digest);
      const files = [".claude/agents/critic.md", ".codex/agents/critic.toml"];
      const before = yield* Effect.forEach(files, read);
      yield* putSkill({ harnesses: ALL }, skill.digest);
      assert.deepStrictEqual(
        yield* Effect.forEach(files, read),
        before.map((text) => text.replace("/.agents/skills-store/", "/.agents/skills/")),
      );
      assert.include(before[1], "ratio = 1.0 # exact");
    }),
  );

  it.effect("edits a linked skill where it is and keeps sight of it without a harness", () =>
    Effect.gen(function* () {
      const { fs, library, at, write, read, exists, putSkill } = yield* setup;
      yield* write("work/mine/SKILL.md", "Look.\n");
      yield* write("work/mine/old.txt", "old");
      yield* write("work/mine/__pycache__/x.pyc", "x");
      yield* write(".claude/skills/other/SKILL.md", "Look.\n");
      yield* fs.symlink(at("work/mine"), at(".claude/skills/review"));
      const folder = yield* fs.stat(at("work/mine"));
      const { digest } = yield* library.get({ kind: "skill", name: "review" });
      const files = ["SKILL.md", "docs/new.md", "Thumbs.db"].map((path) => ({
        path,
        contentBase64: base64("New.\n"),
      }));
      const edited = yield* putSkill({ files, harnesses: ["claude"] }, digest);
      assert.strictEqual(yield* read("work/mine/SKILL.md"), "New.\n");
      assert.strictEqual(yield* read("work/mine/docs/new.md"), "New.\n");
      assert.deepStrictEqual((yield* fs.readDirectory(at("work/mine"))).sort(), [
        "SKILL.md",
        "__pycache__",
        "docs",
      ]);
      assert.deepStrictEqual((yield* fs.stat(at("work/mine"))).ino, folder.ino);

      const hidden = yield* putSkill({ files, harnesses: [] }, edited.digest);
      assert.isFalse(yield* exists(".claude/skills/review"));
      const entry = (yield* library.list).skills.find(({ name }) => name === "review");
      assert.strictEqual(entry?.digest, hidden.digest);
      assert.strictEqual(entry?.sync?.digest, hidden.digest);
      assert.strictEqual(yield* read("work/mine/SKILL.md"), "New.\n");
    }),
  );

  it.effect("brings back what a stopped change had moved aside", () =>
    Effect.gen(function* () {
      const { fs, start, library, at, write, read } = yield* setup;
      yield* write(".claude/skills/.t3-library-abc/review/SKILL.md", "Only copy.\n");
      yield* write(".claude/skills/.t3-library-tmp-abc/half/SKILL.md", "Half.\n");
      yield* write(".claude/agents/team/.t3-library-abc/critic.md", "Agent.\n");
      yield* start;
      assert.strictEqual(yield* read(".claude/skills/review/SKILL.md"), "Only copy.\n");
      assert.strictEqual(yield* read(".claude/agents/team/critic.md"), "Agent.\n");

      yield* write(".claude/skills/.t3-library-def/review/SKILL.md", "Old.\n");
      // Another running server is still using this one.
      const busy = `.t3-library-${process.ppid}-abc`;
      yield* write(`.claude/skills/${busy}/busy/SKILL.md`, "Busy.\n");
      yield* library.list;
      assert.strictEqual(yield* read(".claude/skills/review/SKILL.md"), "Only copy.\n");
      assert.deepStrictEqual((yield* fs.readDirectory(at(".claude/skills"))).sort(), [
        busy,
        "review",
      ]);
    }),
  );

  it.effect("replaces and deletes nothing that is not its own", () =>
    Effect.gen(function* () {
      const { fs, library, at, write, read, exists, putSkill, putAgent } = yield* setup;
      yield* write(".codex/skills/other/SKILL.md", "Look.\n");
      yield* write(".codex/config.toml", "");
      yield* fs.symlink(at("usb/review"), at(".codex/skills/review"));
      const refused = yield* Effect.flip(putSkill({ harnesses: ["codex"] }, null));
      assert.strictEqual(refused.reason, "invalid");
      assert.strictEqual(yield* fs.readLink(at(".codex/skills/review")), at("usb/review"));
      yield* fs.remove(at(".codex/skills/review"));

      yield* write(".claude/skills/review/SKILL.md", "Look.\n");
      yield* write(".claude/skills/review/docs/a.md", "a");
      yield* fs.symlink("docs/a.md", at(".claude/skills/review/b.md"));
      yield* fs.makeDirectory(at(".claude/skills/review/out"));
      const { item, digest } = yield* library.get({ kind: "skill", name: "review" });
      assert(item.kind === "skill");
      const moved = yield* putSkill({ files: item.skill.files, harnesses: ALL }, digest);
      assert.strictEqual(yield* fs.readLink(at(".agents/skills/review/b.md")), "docs/a.md");
      assert.isTrue(yield* exists(".agents/skills/review/out"));

      const text = "---\nname: critic\ndescription: Reviews\n---\n";
      yield* write(".gemini/config/agents/critic/agent.md", text);
      yield* write(".gemini/config/agents/critic/.notes", "mine");
      const agent = yield* library.get({ kind: "agent", name: "critic" });
      yield* library.remove({ kind: "agent", name: "critic", expectedDigest: agent.digest });
      assert.isFalse(yield* exists(".gemini/config/agents/critic/agent.md"));
      assert.strictEqual(yield* read(".gemini/config/agents/critic/.notes"), "mine");

      yield* putAgent({ name: "user", skills: ["review"], claude: {} }, null);
      const removal = { kind: "skill", name: "review" } as const;
      const used = yield* Effect.flip(
        library.remove({
          ...removal,
          expectedDigest: moved.digest,
          tombstone: { ...removal, scope: everywhere, updatedAt: "2999-01-01T00:00:00.000Z" },
        }),
      );
      assert.strictEqual(used.reason, "invalid");
      assert.include(used.message, "user");
    }),
  );

  it.effect("installs the inspected commit from Git and keeps the rest of npx skills' lock", () =>
    Effect.gen(function* () {
      const { fs, library, at, write, read, exists } = yield* setup;
      const vcs = yield* VcsProcess.VcsProcess;
      const git = Effect.fnUntraced(function* (...args: ReadonlyArray<string>) {
        const { stdout } = yield* vcs.run({
          operation: "test",
          command: "git",
          args: ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
          cwd: at("work"),
        });
        return stdout.trim();
      });
      const publish = Effect.fnUntraced(function* (text: string) {
        yield* write("work/skills/lint/SKILL.md", text);
        yield* git("add", "-A");
        // The test setup turns core.fileMode off.
        yield* git("update-index", "--chmod=+x", "skills/lint/run.sh");
        yield* git("commit", "--quiet", "-m", "change");
        yield* git("push", "--quiet", at("github/acme/tools.git"), "HEAD:refs/heads/main");
      });
      yield* write("work/README.md", "tools");
      yield* write("work/skills/lint/logo.bin", "");
      yield* fs.writeFile(at("work/skills/lint/logo.bin"), new Uint8Array([0, 255, 10, 13, 200]));
      yield* write("work/skills/lint/run.sh", "#!/bin/sh\n");
      yield* git("init", "--quiet", "--initial-branch=main");
      yield* git("init", "--quiet", "--bare", "--initial-branch=main", at("github/acme/tools.git"));
      yield* git(
        "--git-dir",
        at("github/acme/tools.git"),
        "config",
        "uploadpack.allowFilter",
        "true",
      );
      yield* publish("---\nname: lint\ndescription: Lints\n---\nOne\n");

      const other = { source: "x/y", sourceType: "well-known", odd: [1] };
      yield* write(
        ".agents/.skill-lock.json",
        JSON.stringify({ version: 3, skills: { other }, future: { a: 1 } }),
      );
      const { skills } = yield* library.inspectSource({ source: "https://github.com/acme/tools" });
      const [lint] = skills;
      assert(lint !== undefined && skills.length === 1);
      assert.strictEqual(lint.description, "Lints");
      assert.strictEqual(lint.source.treeHash, yield* git("rev-parse", "HEAD:skills/lint"));

      yield* publish("---\nname: lint\n---\nTwo\n");
      const installed = yield* library.installSkill({
        name: lint.name,
        source: lint.source,
        harnesses: ["claude"],
        scope: everywhere,
        expectedDigest: null,
      });
      assert.include(yield* read(".claude/skills/lint/SKILL.md"), "One");
      assert.deepStrictEqual(
        [...(yield* fs.readFile(at(".claude/skills/lint/logo.bin")))],
        [0, 255, 10, 13, 200],
      );
      const script = yield* fs.stat(at(".claude/skills/lint/run.sh"));
      assert.notStrictEqual(script.mode & 0o111, 0);
      const lock = JSON.parse(yield* read(".agents/.skill-lock.json"));
      assert.deepStrictEqual([lock.future, lock.skills.other], [{ a: 1 }, other]);
      assert.strictEqual(lock.skills.lint.skillFolderHash, lint.source.treeHash);
      assert.strictEqual(lock.skills.lint.skillPath, "skills/lint/SKILL.md");

      const { updates, failures } = yield* library.checkUpdates;
      assert.deepStrictEqual(failures, []);
      const [update] = updates;
      assert(update !== undefined);
      yield* library.installSkill({
        name: "lint",
        source: update.source,
        harnesses: ["claude"],
        scope: everywhere,
        expectedDigest: installed.digest,
      });
      assert.include(yield* read(".claude/skills/lint/SKILL.md"), "Two");
      assert.deepStrictEqual((yield* library.checkUpdates).updates, []);

      const stored = yield* library.get({ kind: "skill", name: "lint" });
      assert(stored.item.kind === "skill");
      const { source: _unknownThere, ...copy } = stored.item.skill;
      const edited = { path: "notes.md", contentBase64: base64("From a machine without a lock\n") };
      yield* library.put({
        item: { kind: "skill", skill: { ...copy, files: [...copy.files, edited] } },
        scope: everywhere,
        expectedDigest: stored.digest,
      });
      const kept = JSON.parse(yield* read(".agents/.skill-lock.json"));
      assert.strictEqual(kept.skills.lint.source, "acme/tools");

      yield* fs.remove(at("github"), { recursive: true });
      const offline = yield* library.checkUpdates;
      assert.deepStrictEqual(
        offline.failures.map(({ repository }) => repository),
        ["acme/tools"],
      );

      for (const source of [
        { repository: "--upload-pack=x/y", path: "" },
        { repository: "acme/tools", path: "", ref: "--upload-pack=x" },
        { repository: "acme/tools", path: "../..", commit: lint.source.commit ?? "" },
      ]) {
        const refused = yield* Effect.flip(
          library.installSkill({
            name: "evil",
            source: { commit: lint.source.commit ?? "", ...source },
            harnesses: [],
            scope: everywhere,
            expectedDigest: null,
          }),
        );
        assert.strictEqual(refused.reason, "invalid");
      }
      assert.isFalse(yield* exists(".agents/skills-store/evil"));
    }).pipe(Effect.provide(VcsProcess.layer)),
  );
});
