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
  const library = yield* AgentLibrary.AgentLibrary.pipe(Effect.provide(layer));
  return {
    fs,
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
      const run = yield* library.resolveForThread({ driverKind: "codex", name: "critic" });
      assert.include(run.prompt, pathIn(".agents/skills"));
      const absent = yield* Effect.flip(
        library.resolveForThread({ driverKind: "antigravity", name: "critic" }),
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
