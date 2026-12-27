/**
 * The user's own agents and skills, in the folders the harnesses read. The files are the source of
 * truth; `agent-library.json` only remembers what was last synced.
 */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's symlink has no type argument, and Windows needs a junction to link without elevation.
import * as NodeFSP from "node:fs/promises";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- A digest of canonical JSON stays a plain function.
import * as NodeCrypto from "node:crypto";

import {
  AgentLibraryError,
  LibraryAgent,
  type LibraryAgentEntry,
  type LibraryCheckUpdatesResult,
  type LibraryGetInput,
  type LibraryGetResult,
  type LibraryHarness,
  type LibraryInspectSourceInput,
  type LibraryInspectSourceResult,
  type LibraryInstallSkillInput,
  type LibraryItemKind,
  LibraryItemName,
  type LibraryListResult,
  type LibraryPutInput,
  type LibraryPutResult,
  type LibraryRemoveInput,
  type LibrarySkill,
  type LibrarySkillEntry,
  type LibrarySkillFile,
  type LibrarySkillSource,
  LibrarySyncRecord,
  type LibrarySyncScope,
  LibraryTombstone,
} from "@t3tools/contracts/agentLibrary";
import type {
  ProviderInstanceConfig,
  ProviderInstanceConfigMap,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import {
  ClaudeSettings,
  CodexSettings,
  resolveProviderInstanceEnabled,
} from "@t3tools/contracts/settings";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { expandHomeVariable } from "@t3tools/provider-core/server/pathExpansion";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import { resolveAntigravityUserHome } from "../provider/Drivers/AntigravitySkills.ts";
import { resolveClaudeHomePath } from "../provider/Drivers/ClaudeHome.ts";
import { resolveCodexHomeLayout } from "../provider/Drivers/CodexHomeLayout.ts";
import { deriveProviderInstanceConfigMap } from "../provider/ProviderInstanceRegistryHydration.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { isProcessAlive } from "../serverRuntimeState.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  type AgentFile,
  canonicalJson,
  normalizeAgent,
  parseAgentFile,
  parseFrontmatter,
  promptWithSkills,
  renderAgentFile,
  renderSkillPaths,
  skillNameOfPath,
  startsWithSkillBlock,
} from "./agentFiles.ts";
import {
  badPath,
  byPath,
  isIgnoredSkillFile,
  isSkillFilePath,
  LEFTOVER_PREFIX,
  normalizeSkillFiles,
  skillPathsProblem,
} from "./skillFiles.ts";
import { makeSkillSource, sourceProblem } from "./skillSource.ts";

export class AgentLibrary extends Context.Service<
  AgentLibrary,
  {
    readonly list: Effect.Effect<LibraryListResult, AgentLibraryError>;
    readonly get: (input: LibraryGetInput) => Effect.Effect<LibraryGetResult, AgentLibraryError>;
    readonly put: (input: LibraryPutInput) => Effect.Effect<LibraryPutResult, AgentLibraryError>;
    readonly remove: (input: LibraryRemoveInput) => Effect.Effect<void, AgentLibraryError>;
    readonly inspectSource: (
      input: LibraryInspectSourceInput,
    ) => Effect.Effect<LibraryInspectSourceResult, AgentLibraryError>;
    readonly installSkill: (
      input: LibraryInstallSkillInput,
    ) => Effect.Effect<LibraryPutResult, AgentLibraryError>;
    readonly checkUpdates: Effect.Effect<LibraryCheckUpdatesResult, AgentLibraryError>;
    /**
     * The agent as a thread on that provider instance runs it: `prompt` includes the block naming
     * its skills' files. Fails `not-found` when the instance's own config folder has no such agent.
     */
    readonly resolveForThread: (input: {
      readonly driverKind: string;
      readonly instanceId: ProviderInstanceId;
      readonly name: string;
    }) => Effect.Effect<LibraryAgent, AgentLibraryError>;
  }
>()("t3/agentLibrary/AgentLibrary") {}

const HARNESSES: ReadonlyArray<LibraryHarness> = ["antigravity", "claude", "codex"];
const HARNESS_LABELS = { claude: "Claude", codex: "Codex", antigravity: "Antigravity" } as const;
const HARNESS_OF_DRIVER = new Map<string, LibraryHarness>([
  ["claudeAgent", "claude"],
  ["codex", "codex"],
  ["antigravity", "antigravity"],
]);

/**
 * What a change moved aside, and must come back if the change was cut off. Named by process, since
 * two servers can share these folders and one must not take back what the other is changing.
 */
const ASIDE_PREFIX = `${LEFTOVER_PREFIX}${process.pid}-`;
/** Unfinished or finished with, so safe to delete whenever its process is gone. */
const SCRAP_PREFIX = `${LEFTOVER_PREFIX}tmp-${process.pid}-`;
const LEFTOVER = /^\.t3-library-(tmp-)?(?:(\d+)-)?/;
const MAX_AGENT_DEPTH = 6;
const HASH_CHUNK_BYTES = 3 * 1024 * 1024;
const GIT_CHECKOUT = "It is a Git checkout, which T3 Code leaves alone.";

const isLibraryError = Schema.is(AgentLibraryError);
const isItemName = Schema.is(LibraryItemName);
const isLibraryAgent = Schema.is(LibraryAgent);
const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);
const decodeCodexSettings = Schema.decodeUnknownOption(CodexSettings);

const SyncFile = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    items: Schema.Record(Schema.String, LibrarySyncRecord),
    tombstones: Schema.Record(Schema.String, LibraryTombstone),
  }),
);
type SyncFile = typeof SyncFile.Type;
const decodeSyncFile = Schema.decodeUnknownEffect(SyncFile);
const encodeSyncFile = Schema.encodeEffect(SyncFile);

const JsonFields = Schema.Record(Schema.String, Schema.Json);
const LockFile = Schema.fromJsonString(JsonFields);
const decodeLockFile = Schema.decodeUnknownOption(LockFile);
const decodeFields = Schema.decodeUnknownOption(JsonFields);
/** `npx skills`' entry for a skill it installed from GitHub. */
const decodeLockEntry = Schema.decodeUnknownOption(
  Schema.Struct({
    source: Schema.String,
    sourceType: Schema.Literal("github"),
    skillPath: Schema.optional(Schema.String),
    skillFolderHash: Schema.optional(Schema.String),
    ref: Schema.optional(Schema.String),
    commit: Schema.optional(Schema.String),
  }),
);

const failure = (
  reason: AgentLibraryError["reason"],
  message: string,
  cause?: unknown,
): AgentLibraryError =>
  new AgentLibraryError({ reason, message, ...(cause === undefined ? {} : { cause }) });

/** Keeps an error already meant for the user, and names what failed for any other. */
const orIo = (message: string) => (cause: unknown) =>
  isLibraryError(cause) ? cause : failure("io", message, cause);

/** Indented as `npx skills` writes it. */
const printJson = (value: Schema.Json) => `${JSON.stringify(value, null, 2)}\n`;

const digestOf = (value: unknown) =>
  NodeCrypto.createHash("sha256").update(canonicalJson(value)).digest("hex");
const agentDigest = (agent: unknown) => digestOf({ kind: "agent", agent });
/**
 * A skill's digest, fed piece by piece in path order: a large skill need not fit in memory, nor its
 * canonical JSON in one string. Neither the executable bit, which Windows lacks, nor the source counts.
 */
const skillHash = () => {
  const hash = NodeCrypto.createHash("sha256").update('{"files":[');
  let separator = "";
  return {
    startFile: () => {
      hash.update(`${separator}{"contentBase64":"`);
      separator = ",";
    },
    addBase64: (text: string) => {
      hash.update(text);
    },
    endFile: (path: string) => {
      hash.update(`","path":${JSON.stringify(path)}}`);
    },
    digest: ({ name, harnesses }: Pick<SkillOnDisk, "name" | "harnesses">) => {
      const rest = canonicalJson({ kind: "skill", name, harnesses: [...harnesses].sort() });
      return hash.update(`],${rest.slice(1)}`).digest("hex");
    },
  };
};
const skillDigest = (skill: Pick<LibrarySkill, "name" | "files" | "harnesses">) => {
  const hash = skillHash();
  for (const file of skill.files) {
    hash.startFile();
    hash.addBase64(file.contentBase64);
    hash.endFile(file.path);
  }
  return hash.digest(skill);
};

const itemKey = (kind: LibraryItemKind, name: string) => `${kind}:${name}`;

interface Folders {
  /** `~/.agents/skills`: Codex and other tools read it. */
  readonly shared: string;
  /** `~/.agents/skills-store`: no harness reads it. */
  readonly store: string;
  readonly skills: Record<LibraryHarness, ReadonlyArray<string>>;
  readonly agents: Record<LibraryHarness, ReadonlyArray<string>>;
  /** Each provider instance's own agents folder, disabled instances included. */
  readonly instanceAgents: ReadonlyMap<
    string,
    { readonly harness: LibraryHarness; readonly folder: string }
  >;
  readonly lock: string;
}

interface AgentFileOnDisk {
  readonly harness: LibraryHarness;
  readonly root: string;
  readonly path: string;
  /** Whether it is reached through a link that leaves `root`, so it is someone else's file. */
  readonly foreign: boolean;
  readonly file: AgentFile;
}

/** An agent merged from its files. `agent` may not decode when `problem` is set. */
interface AgentOnDisk {
  readonly name: string;
  readonly files: ReadonlyArray<AgentFileOnDisk>;
  readonly agent: Omit<LibraryAgent, "name"> & { readonly name: string };
  readonly harnesses: ReadonlyArray<LibraryHarness>;
  readonly problem?: string;
}

interface SkillOnDisk {
  readonly name: string;
  /** Its real folder, or the first of its separate copies. */
  readonly folder: string;
  /** Every real folder it has. */
  readonly copies: ReadonlyArray<string>;
  /** The places that lead to another copy than `folder`. */
  readonly strays: ReadonlyArray<string>;
  /** Whether that folder is this skill's own place in one of ours, not somewhere a link leads. */
  readonly owned: boolean;
  /** The folder as agents are told it, ending in the skill's name. */
  readonly namedFolder: string;
  readonly places: ReadonlySet<string>;
  readonly harnesses: ReadonlyArray<LibraryHarness>;
  readonly problem?: string;
}

interface SkillFiles {
  readonly files: ReadonlyArray<LibrarySkillFile>;
  /** Files that are links, with the file in the skill each leads to. */
  readonly links: ReadonlyMap<string, string>;
  readonly emptyFolders: ReadonlyArray<string>;
  /** Each file's permissions, so rebuilding the folder never opens up a private one. */
  readonly modes: ReadonlyMap<string, number>;
}

interface PlacedFile extends LibrarySkillFile {
  readonly linkTo?: string | undefined;
  readonly mode?: number | undefined;
}

/** File changes that are undone together when a later one fails. */
interface Changes {
  readonly write: (file: string, contents: string) => Effect.Effect<void, AgentLibraryError>;
  /** Moves a file, folder or link aside. A link's target is never touched. */
  readonly remove: (target: string) => Effect.Effect<void, AgentLibraryError>;
  /** Puts a whole folder in place at once, over the one that was there. */
  readonly placeFolder: (
    target: string,
    files: ReadonlyArray<PlacedFile>,
    emptyFolders: ReadonlyArray<string>,
  ) => Effect.Effect<void, AgentLibraryError>;
  /** Changes a folder that is not ours file by file, so the folder itself stays. */
  readonly editFolder: (
    folder: string,
    before: SkillFiles,
    files: ReadonlyArray<PlacedFile>,
  ) => Effect.Effect<void, AgentLibraryError>;
  readonly link: (target: string, at: string) => Effect.Effect<void, AgentLibraryError>;
}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const settings = yield* ServerSettings.ServerSettingsService;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const home = yield* HostProcess.HomeDirectory;
  const environment = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  const yaml = yield* Effect.promise(() => import("yaml"));
  const source = yield* makeSkillSource(yaml);
  const lock = yield* Semaphore.make(1);
  const syncPath = path.join(stateDir, "agent-library.json");
  // The home helpers read these when called, and must find the same home this service was built with.
  const services = Context.make(FileSystem.FileSystem, fs).pipe(
    Context.add(Path.Path, path),
    Context.add(HostProcess.HomeDirectory, home),
    Context.add(HostProcess.Platform, platform),
  );

  const tilde = (file: string) =>
    file.startsWith(`${home}${path.sep}`) ? `~${file.slice(home.length)}` : file;
  const lstat = (file: string) =>
    fs.lstat(file).pipe(
      Effect.asSome,
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeedNone),
      Effect.mapError(orIo(`Could not read ${tilde(file)}.`)),
    );
  const names = (folder: string) =>
    fs.readDirectory(folder).pipe(
      Effect.map((entries) => entries.filter((name) => !name.startsWith(".")).sort()),
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed<Array<string>>([])),
      Effect.mapError(orIo(`Could not read ${tilde(folder)}.`)),
    );
  const readText = (file: string) =>
    fs.readFileString(file).pipe(
      Effect.asSome,
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeedNone),
      Effect.mapError(orIo(`Could not read ${tilde(file)}.`)),
    );

  /** The real path of a folder that may not exist yet, so two spellings of it compare equal. */
  const realFolder = (folder: string): Effect.Effect<string> =>
    fs.realPath(folder).pipe(
      Effect.catch(() => {
        const parent = path.dirname(folder);
        return parent === folder
          ? Effect.succeed(folder)
          : Effect.map(realFolder(parent), (real) => path.join(real, path.basename(folder)));
      }),
    );

  const findFolders = Effect.fn("AgentLibrary.findFolders")(function* () {
    const instances = Object.entries(
      yield* settings.getSettings.pipe(
        Effect.map((current): ProviderInstanceConfigMap =>
          deriveProviderInstanceConfigMap(current),
        ),
        Effect.mapError(orIo("Could not read the settings that name the providers' folders.")),
      ),
    );
    // An instance's own environment can move its home, as it does when T3 starts the agent.
    const variable = (instance: ProviderInstanceConfig, name: string) => {
      const value = instance.environment?.findLast((entry) => entry.name === name)?.value;
      return (
        (typeof value === "string"
          ? expandHomeVariable(name, value, home)
          : environment[name]
        )?.trim() ?? ""
      );
    };
    const geminiConfig = (env: NodeJS.ProcessEnv) =>
      path.join(resolveAntigravityUserHome(platform, env, home), ".gemini", "config");
    const homes: Record<LibraryHarness, Array<string>> = { claude: [], codex: [], antigravity: [] };
    const instanceHomes: Array<readonly [string, LibraryHarness, string]> = [];
    for (const [instanceId, instance] of instances) {
      const harness = HARNESS_OF_DRIVER.get(instance.driver);
      if (harness === undefined) continue;
      let folder: string;
      if (harness === "claude") {
        const config = decodeClaudeSettings(instance.config ?? {});
        if (Option.isNone(config)) continue;
        folder = yield* resolveClaudeHomePath(config.value, {
          CLAUDE_CONFIG_DIR: variable(instance, "CLAUDE_CONFIG_DIR"),
        }).pipe(Effect.provideContext(services));
      } else if (harness === "codex") {
        const config = decodeCodexSettings(instance.config ?? {});
        if (Option.isNone(config)) continue;
        const codexHome = variable(instance, "CODEX_HOME");
        // Managed Codex sets CODEX_HOME itself. A shadow home links the shared home's entries.
        const layout = yield* resolveCodexHomeLayout(
          config.value.setupMode !== "managed" &&
            config.value.homePath.trim() === "" &&
            codexHome !== ""
            ? { ...config.value, homePath: codexHome }
            : config.value,
        ).pipe(Effect.provideContext(services));
        folder = layout.sharedHomePath;
      } else {
        const merged = yield* mergeProviderInstanceEnvironment(
          instance.environment,
          environment,
        ).pipe(Effect.provideContext(services));
        folder = geminiConfig(merged);
      }
      instanceHomes.push([instanceId, harness, folder]);
      if (resolveProviderInstanceEnabled(instance)) homes[harness].push(folder);
    }
    // With no instance enabled, the harness still has its usual folder.
    if (homes.claude.length === 0) homes.claude.push(path.join(home, ".claude"));
    if (homes.codex.length === 0) homes.codex.push(path.join(home, ".codex"));
    if (homes.antigravity.length === 0) homes.antigravity.push(geminiConfig(environment));
    const real = (folders: ReadonlyArray<string>) =>
      Effect.map(Effect.forEach(folders, realFolder), (found) => [...new Set(found)]);
    const inHomes = (harness: LibraryHarness, name: string) =>
      real(homes[harness].map((folder) => path.join(folder, name)));
    const agentsHome = path.join(home, ".agents");
    const xdgState = environment.XDG_STATE_HOME?.trim();
    return {
      shared: yield* realFolder(path.join(agentsHome, "skills")),
      store: yield* realFolder(path.join(agentsHome, "skills-store")),
      skills: {
        claude: yield* inHomes("claude", "skills"),
        codex: yield* inHomes("codex", "skills"),
        antigravity: yield* inHomes("antigravity", "skills"),
      },
      agents: {
        claude: yield* inHomes("claude", "agents"),
        codex: yield* inHomes("codex", "agents"),
        antigravity: yield* inHomes("antigravity", "agents"),
      },
      instanceAgents: new Map(
        yield* Effect.forEach(instanceHomes, ([instanceId, harness, folder]) =>
          Effect.map(
            realFolder(path.join(folder, "agents")),
            (agents) => [instanceId, { harness, folder: agents }] as const,
          ),
        ),
      ),
      lock: xdgState
        ? path.join(xdgState, "skills", ".skill-lock.json")
        : path.join(agentsHome, ".skill-lock.json"),
    } satisfies Folders;
  });

  // ── Agents ────────────────────────────────────────────────────────────────

  /** Candidate files under one agents folder, with the name each falls back to. */
  const agentFilesIn = Effect.fn("AgentLibrary.agentFilesIn")(function* (
    harness: LibraryHarness,
    folder: string,
    depth = 0,
  ): Effect.fn.Return<Array<{ path: string; fallback: string }>, AgentLibraryError> {
    const found: Array<{ path: string; fallback: string }> = [];
    const extension = harness === "codex" ? ".toml" : ".md";
    for (const name of yield* names(folder)) {
      const file = path.join(folder, name);
      const info = yield* fs.stat(file).pipe(Effect.option);
      if (Option.isNone(info)) continue;
      if (info.value.type === "File" && name.endsWith(extension)) {
        found.push({ path: file, fallback: name.slice(0, -extension.length) });
      } else if (info.value.type === "Directory" && harness === "claude") {
        if (depth < MAX_AGENT_DEPTH) found.push(...(yield* agentFilesIn(harness, file, depth + 1)));
      } else if (info.value.type === "Directory" && harness === "antigravity") {
        const nested = path.join(file, "agent.md");
        if (yield* fs.exists(nested).pipe(Effect.orElseSucceed(() => false))) {
          found.push({ path: nested, fallback: name });
        }
      }
    }
    return found;
  });

  const portableOf = ({ harness, file }: AgentFileOnDisk) => ({
    description: file.description,
    prompt: file.prompt,
    skills: file.skillPaths.map(skillNameOfPath),
    [harness]: file.options,
  });

  const mergeAgent = (name: string, files: ReadonlyArray<AgentFileOnDisk>): AgentOnDisk => {
    const firsts = HARNESSES.flatMap(
      (harness) => files.find((file) => file.harness === harness) ?? [],
    );
    const [lead = files[0]!] = firsts.filter(({ file }) => file.problem === undefined);
    const shown = (file: AgentFileOnDisk) => tilde(file.path);
    const sharedPart = ({ file }: AgentFileOnDisk) =>
      canonicalJson([file.description, file.prompt, file.skillPaths.map(skillNameOfPath)]);
    const broken = files.find(({ file }) => file.problem !== undefined);
    const foreign = files.find((file) => file.foreign);
    const problem = (() => {
      if (!isItemName(name)) {
        return "Its name is not made of lowercase letters, digits, dashes and underscores.";
      }
      if (broken !== undefined) return `${shown(broken)}: ${broken.file.problem}`;
      if (foreign !== undefined) {
        return `${shown(foreign)} is a link to a file outside ${tilde(foreign.root)}, so T3 Code leaves it alone.`;
      }
      for (const first of firsts) {
        for (const other of files) {
          if (other === first || other.harness !== first.harness) continue;
          if (other.root === first.root) {
            return `${shown(first)} and ${shown(other)} both define it. Keep one.`;
          }
          if (canonicalJson(portableOf(other)) !== canonicalJson(portableOf(first))) {
            return `${shown(first)} and ${shown(other)} differ. Make them match, or keep one.`;
          }
        }
        if (sharedPart(first) !== sharedPart(lead)) {
          return `${shown(lead)} and ${shown(first)} have a different description, prompt or skills.`;
        }
      }
      return lead.file.skillPaths.map(skillNameOfPath).every((skill) => isItemName(skill))
        ? undefined
        : `${shown(lead)} names a skill T3 Code cannot use.`;
    })();
    return {
      name,
      files,
      agent: {
        name,
        description: lead.file.description,
        prompt: lead.file.prompt,
        skills: lead.file.skillPaths.map(skillNameOfPath),
        ...Object.fromEntries(firsts.map(({ harness, file }) => [harness, file.options])),
      },
      harnesses: firsts.map(({ harness }) => harness),
      ...(problem === undefined ? {} : { problem }),
    };
  };

  const readAgents = Effect.fn("AgentLibrary.readAgents")(function* (folders: Folders) {
    const byName = new Map<string, Array<AgentFileOnDisk>>();
    for (const harness of HARNESSES) {
      for (const root of folders.agents[harness]) {
        for (const candidate of yield* agentFilesIn(harness, root)) {
          const text = yield* readText(candidate.path);
          if (Option.isNone(text)) continue;
          const file = parseAgentFile(harness, text.value, candidate.fallback, yaml);
          if (file === undefined) continue;
          const real = yield* realFolder(candidate.path);
          const foreign = !real.startsWith(`${root}${path.sep}`);
          byName.set(file.name, [
            ...(byName.get(file.name) ?? []),
            { harness, root, path: candidate.path, foreign, file },
          ]);
        }
      }
    }
    return new Map([...byName].map(([name, files]) => [name, mergeAgent(name, files)] as const));
  });

  // ── Skills ────────────────────────────────────────────────────────────────

  const skillRoots = (folders: Folders) => [
    ...new Set([
      folders.shared,
      folders.store,
      ...HARNESSES.flatMap((harness) => folders.skills[harness]),
    ]),
  ];
  /** Antigravity loads `.agents/skills` from projects only, so of the harnesses just Codex sees the shared folder. */
  const harnessesSeeing = (folders: Folders, places: ReadonlySet<string>, name: string) =>
    HARNESSES.filter((harness) =>
      [...folders.skills[harness], ...(harness === "codex" ? [folders.shared] : [])].some((root) =>
        places.has(path.join(root, name)),
      ),
    );

  const locateSkills = Effect.fn("AgentLibrary.locateSkills")(function* (folders: Folders) {
    const found = new Map<string, Map<string, string>>();
    for (const root of skillRoots(folders)) {
      for (const name of yield* names(root)) {
        const place = path.join(root, name);
        const folder = yield* fs.realPath(place).pipe(Effect.option);
        // A dangling link, a loose file, or a folder that groups skills is not a skill.
        if (Option.isNone(folder)) continue;
        const manifest = path.join(folder.value, "SKILL.md");
        if (!(yield* fs.exists(manifest).pipe(Effect.orElseSucceed(() => false)))) continue;
        found.set(name, (found.get(name) ?? new Map<string, string>()).set(place, folder.value));
      }
    }
    return new Map(
      [...found].map(([name, placed]) => {
        const places = new Set(placed.keys());
        const real = [...new Set(placed.values())];
        const folder = real[0]!;
        const problem = !isItemName(name)
          ? "Its folder's name is not made of lowercase letters, digits, dashes and underscores."
          : undefined;
        const skill: SkillOnDisk = {
          name,
          folder,
          copies: real,
          strays: [...placed].flatMap(([place, leadsTo]) => (leadsTo === folder ? [] : [place])),
          owned: places.has(folder),
          namedFolder: path.basename(folder) === name ? folder : [...places][0]!,
          places,
          harnesses: harnessesSeeing(folders, places, name),
          ...(problem === undefined ? {} : { problem }),
        };
        return [name, skill] as const;
      }),
    );
  });

  /** What the skill's folder holds, or why it cannot be carried whole. Reads no contents. */
  const scanSkill = Effect.fn("AgentLibrary.scanSkill")(function* (folder: string) {
    const files: Array<{ path: string; file: string; mode: number; size: number }> = [];
    const links = new Map<string, string>();
    const emptyFolders: Array<string> = [];
    // Untraced: one span per skill is enough, not one per folder in it.
    const walk = Effect.fnUntraced(function* (
      directory: string,
      prefix: string,
    ): Effect.fn.Return<string | undefined, AgentLibraryError> {
      const entries = yield* fs
        .readDirectory(directory)
        .pipe(Effect.mapError(orIo(`Could not read ${tilde(directory)}.`)));
      if (entries.includes(".git")) {
        return prefix === "" ? GIT_CHECKOUT : `${prefix.slice(0, -1)} is a Git checkout.`;
      }
      if (entries.length === 0 && prefix !== "") emptyFolders.push(prefix.slice(0, -1));
      for (const name of entries.sort()) {
        if (isIgnoredSkillFile(name)) continue;
        const file = path.join(directory, name);
        const relative = `${prefix}${name}`;
        if (!isSkillFilePath(relative)) {
          return badPath(relative);
        }
        const link = yield* lstat(file);
        const info = yield* fs.stat(file).pipe(Effect.option);
        if (Option.isNone(info)) return `${relative} is a broken link.`;
        if (Option.isSome(link) && link.value.type === "SymbolicLink") {
          const target = yield* fs
            .realPath(file)
            .pipe(Effect.mapError(orIo(`Could not read ${tilde(file)}.`)));
          if (!target.startsWith(`${folder}${path.sep}`)) {
            return `${relative} links outside the skill's folder.`;
          }
          // A linked folder could contain itself.
          if (info.value.type === "Directory") return `${relative} is a link to a folder.`;
          links.set(relative, path.relative(folder, target).split(path.sep).join("/"));
        }
        if (info.value.type === "Directory") {
          const problem = yield* walk(file, `${relative}/`);
          if (problem !== undefined) return problem;
          continue;
        }
        if (info.value.type !== "File") return `${relative} is not a regular file.`;
        files.push({
          path: relative,
          file,
          mode: info.value.mode & 0o777,
          size: Number(info.value.size),
        });
      }
      return undefined;
    });
    const problem = (yield* walk(folder, "")) ?? skillPathsProblem(files.map((file) => file.path));
    return problem === undefined ? { files: files.sort(byPath), links, emptyFolders } : { problem };
  });
  const readBase64 = (file: string) =>
    fs.readFile(file).pipe(
      Effect.flatMap((content) =>
        Effect.try({
          try: () => Buffer.from(content).toString("base64"),
          catch: orIo(`${tilde(file)} is too large to read.`),
        }),
      ),
      Effect.mapError(orIo(`Could not read ${tilde(file)}.`)),
    );

  /** Every file of the skill, or why it cannot be carried whole. */
  const readSkillFiles = Effect.fn("AgentLibrary.readSkillFiles")(function* (folder: string) {
    const scan = yield* scanSkill(folder);
    if (scan.problem !== undefined) return { problem: scan.problem };
    const files = yield* Effect.forEach(scan.files, ({ path: relative, file, mode }) =>
      Effect.map(readBase64(file), (contentBase64): LibrarySkillFile => ({
        path: relative,
        contentBase64,
        ...(platform !== "win32" && (mode & 0o111) !== 0 ? { executable: true } : {}),
      })),
    );
    return {
      files,
      links: scan.links,
      emptyFolders: scan.emptyFolders,
      modes: new Map(scan.files.map((file) => [file.path, file.mode])),
    };
  });

  /** One copy's digest, or why it has none. */
  const digestCopy = Effect.fn("AgentLibrary.digestCopy")(
    function* (located: SkillOnDisk, folder: string) {
      const scan = yield* scanSkill(folder);
      if (scan.problem !== undefined) return { folder, digest: "", problem: scan.problem };
      const hash = skillHash();
      for (const { path: relative, file, size } of scan.files) {
        hash.startFile();
        // A stream sets up a whole chunk's buffer however small the file is.
        if (size <= HASH_CHUNK_BYTES) {
          hash.addBase64(yield* readBase64(file));
          hash.endFile(relative);
          continue;
        }
        // Base64 turns 3 bytes into 4 characters, so only whole threes can be encoded on their own.
        let rest = Buffer.alloc(0);
        yield* fs.stream(file, { chunkSize: HASH_CHUNK_BYTES }).pipe(
          Stream.runForEach((chunk) =>
            Effect.sync(() => {
              const bytes = rest.length === 0 ? Buffer.from(chunk) : Buffer.concat([rest, chunk]);
              const whole = bytes.length - (bytes.length % 3);
              hash.addBase64(bytes.toString("base64", 0, whole));
              rest = bytes.subarray(whole);
            }),
          ),
          Effect.mapError(orIo(`Could not read ${tilde(file)}.`)),
        );
        hash.addBase64(rest.toString("base64"));
        hash.endFile(relative);
      }
      return { folder, digest: hash.digest(located) };
    },
    // One unreadable skill must not hide the others, nor keep itself from being deleted.
    (effect, _located, folder) =>
      Effect.catch(effect, (error) =>
        Effect.succeed({ folder, digest: "", problem: error.message }),
      ),
  );

  const readSkill = Effect.fn("AgentLibrary.readSkill")(function* (located: SkillOnDisk) {
    const manifest = yield* readText(path.join(located.folder, "SKILL.md")).pipe(
      Effect.orElseSucceed(() => Option.none<string>()),
    );
    const fields = Option.isSome(manifest)
      ? parseFrontmatter(yaml, manifest.value)?.fields
      : undefined;
    const described = Option.getOrUndefined(decodeFields(fields))?.description;
    const several = located.copies.length > 1;
    const copies = yield* Effect.forEach(located.copies, (folder) => digestCopy(located, folder));
    const broken = copies.find((copy) => copy.problem !== undefined);
    const digests = [...new Set(copies.map((copy) => copy.digest))];
    const problem =
      located.problem ??
      (broken !== undefined
        ? several
          ? `${tilde(broken.folder)}: ${broken.problem}`
          : broken.problem
        : digests.length > 1
          ? `There are separate copies in ${located.copies.map(tilde).join(" and ")}, and they differ. Keep one.`
          : undefined);
    return {
      description: typeof described === "string" ? described.trim() : "",
      digest: broken !== undefined ? "" : digests.length > 1 ? digestOf(digests) : digests[0]!,
      ...(several && broken === undefined
        ? { copies: copies.map(({ folder, digest }) => ({ folder: tilde(folder), digest })) }
        : {}),
      ...(problem === undefined ? {} : { problem }),
    };
  });

  /** `npx skills`' lock file, or undefined when its version is not one T3 Code knows. */
  const readLock = Effect.fn("AgentLibrary.readLock")(function* (folders: Folders) {
    const text = yield* readText(folders.lock);
    if (Option.isNone(text)) return { version: 3, skills: {}, dismissed: {} };
    const file = Option.getOrUndefined(decodeLockFile(text.value));
    return file?.version === 3 ? file : undefined;
  });
  type Lock = Effect.Success<ReturnType<typeof readLock>>;
  const lockEntries = (file: Lock) =>
    Option.getOrElse(decodeFields(file?.skills), (): Record<string, Schema.Json> => ({}));
  const sourceOf = (file: Lock, name: string): LibrarySkillSource | undefined => {
    const entry = Option.getOrUndefined(decodeLockEntry(lockEntries(file)[name]));
    if (entry === undefined) return undefined;
    return {
      repository: entry.source,
      path: (entry.skillPath ?? "").replace(/\/?SKILL\.md$/, ""),
      ...(entry.ref === undefined ? {} : { ref: entry.ref }),
      ...(entry.commit === undefined ? {} : { commit: entry.commit }),
      ...(entry.skillFolderHash === undefined ? {} : { treeHash: entry.skillFolderHash }),
    };
  };

  /**
   * Changes one skill's entry and nothing else in the lock file. `null` drops the entry. A copy from
   * a machine that does not know the source leaves it as it is.
   */
  const writeLockEntry = Effect.fn("AgentLibrary.writeLockEntry")(function* (
    changes: Changes,
    folders: Folders,
    name: string,
    next: LibrarySkillSource | null | undefined,
  ) {
    const file = yield* readLock(folders);
    if (file === undefined) return;
    const { [name]: current, ...others } = lockEntries(file);
    const known = sourceOf(file, name);
    if (next === undefined) return;
    if (next === null && current === undefined) return;
    if (next && canonicalJson(next) === canonicalJson(known)) return;
    let skills: Record<string, Schema.Json> = others;
    if (next) {
      const now = DateTime.formatIso(yield* DateTime.now);
      const {
        ref: _ref,
        commit: _commit,
        skillFolderHash: _hash,
        ...kept
      } = Option.getOrElse(decodeFields(current), (): Record<string, Schema.Json> => ({}));
      skills = {
        ...lockEntries(file),
        [name]: {
          installedAt: now,
          ...kept,
          source: next.repository,
          sourceType: "github",
          sourceUrl:
            known?.repository === next.repository && kept.sourceUrl !== undefined
              ? kept.sourceUrl
              : `https://github.com/${next.repository}.git`,
          skillPath: next.path === "" ? "SKILL.md" : `${next.path}/SKILL.md`,
          ...(next.treeHash === undefined ? {} : { skillFolderHash: next.treeHash }),
          ...(next.ref === undefined ? {} : { ref: next.ref }),
          ...(next.commit === undefined ? {} : { commit: next.commit }),
          updatedAt: now,
        },
      };
    }
    yield* changes.write(folders.lock, printJson({ ...file, skills }));
  });

  // ── Sync record ───────────────────────────────────────────────────────────

  const readSync = Effect.fn("AgentLibrary.readSync")(function* () {
    const text = yield* readText(syncPath);
    if (Option.isNone(text)) return { version: 1, items: {}, tombstones: {} } satisfies SyncFile;
    // Starting over from an unreadable file would forget removals other machines still wait for.
    return yield* decodeSyncFile(text.value).pipe(
      Effect.mapError(orIo(`${tilde(syncPath)} could not be read. Fix or delete it.`)),
    );
  });
  const writeSync = Effect.fn("AgentLibrary.writeSync")(function* (
    changes: Changes,
    file: SyncFile,
  ) {
    const text = yield* encodeSyncFile(file).pipe(
      Effect.mapError(orIo(`Could not save ${tilde(syncPath)}.`)),
    );
    yield* changes.write(syncPath, `${text}\n`);
  });

  /** Now, or just after `others` when a machine with a faster clock wrote them. */
  const stampAfter = Effect.fn("AgentLibrary.stampAfter")(function* (
    ...others: ReadonlyArray<string | undefined>
  ) {
    const times = others.flatMap((other) => {
      const time = Date.parse(other ?? "");
      return Number.isNaN(time) ? [] : [time + 1];
    });
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    return DateTime.formatIso(DateTime.makeUnsafe(Math.max(now, ...times)));
  });

  // ── Writing ───────────────────────────────────────────────────────────────

  /** Runs `body`, and undoes its file changes, newest first, if any part of it fails. */
  const withChanges = Effect.fn("AgentLibrary.withChanges")(function* <A>(
    body: (changes: Changes) => Effect.Effect<A, AgentLibraryError>,
  ) {
    const undo: Array<Effect.Effect<void>> = [];
    const onFailure = <E>(step: Effect.Effect<unknown, E>) => {
      undo.push(Effect.ignore(step, { log: true }));
    };
    const aside: Array<string> = [];
    const removeQuietly = (target: string) =>
      fs.remove(target, { recursive: true, force: true }).pipe(Effect.ignore({ log: true }));
    // A sibling, so each rename stays on one volume; a dot folder, so no harness loads it.
    const siblingFolder = Effect.fn("AgentLibrary.siblingFolder")(function* (
      target: string,
      prefix: string,
    ) {
      const parent = path.dirname(target);
      yield* fs.makeDirectory(parent, { recursive: true });
      return yield* fs.makeTempDirectory({ directory: parent, prefix });
    });
    const remove: Changes["remove"] = Effect.fn("AgentLibrary.remove")(
      function* (target) {
        const folder = yield* siblingFolder(target, ASIDE_PREFIX);
        const kept = path.join(folder, path.basename(target));
        yield* fs.rename(target, kept).pipe(Effect.tapError(() => removeQuietly(folder)));
        aside.push(folder);
        onFailure(fs.rename(kept, target).pipe(Effect.andThen(removeQuietly(folder))));
      },
      (effect, target) => Effect.mapError(effect, orIo(`Could not remove ${tilde(target)}.`)),
    );
    // Renamed first, so a deletion that is cut off never leaves half a folder to bring back.
    const discard = (folder: string) => {
      const scrap = path.join(
        path.dirname(folder),
        path.basename(folder).replace(ASIDE_PREFIX, SCRAP_PREFIX),
      );
      return fs.rename(folder, scrap).pipe(
        Effect.andThen(removeQuietly(scrap)),
        Effect.catch(() => removeQuietly(folder)),
      );
    };
    const fill = Effect.fnUntraced(function* (destination: string, file: PlacedFile) {
      yield* fs.makeDirectory(path.dirname(destination), { recursive: true });
      yield* fs.writeFile(destination, Buffer.from(file.contentBase64, "base64"));
      if (platform === "win32") return;
      const mode = file.mode ?? 0o644;
      if (file.executable === true) yield* fs.chmod(destination, mode | 0o111);
      else if (file.mode !== undefined) yield* fs.chmod(destination, mode & ~0o111);
    });
    const changes: Changes = {
      remove,
      write: Effect.fn("AgentLibrary.write")(
        function* (file, contents) {
          const before = yield* readText(file);
          const write = (text: string) =>
            writeFileStringAtomically({ filePath: file, contents: text }).pipe(
              Effect.provideContext(services),
            );
          yield* write(contents);
          onFailure(Option.isSome(before) ? write(before.value) : fs.remove(file));
        },
        (effect, file) => Effect.mapError(effect, orIo(`Could not write ${tilde(file)}.`)),
      ),
      placeFolder: Effect.fn("AgentLibrary.placeFolder")(
        function* (target, files, emptyFolders) {
          const folder = yield* siblingFolder(target, SCRAP_PREFIX);
          const next = path.join(folder, path.basename(target));
          yield* Effect.gen(function* () {
            for (const file of files) {
              const destination = path.join(next, ...file.path.split("/"));
              // Windows needs elevation to link a file, so there it becomes a copy.
              if (file.linkTo === undefined || platform === "win32") {
                yield* fill(destination, file);
                continue;
              }
              yield* fs.makeDirectory(path.dirname(destination), { recursive: true });
              const to = path.join(next, ...file.linkTo.split("/"));
              yield* fs.symlink(path.relative(path.dirname(destination), to), destination);
            }
            for (const empty of emptyFolders) {
              const taken = files.some((file) => `${empty}/`.startsWith(`${file.path}/`));
              if (!taken) yield* fs.makeDirectory(path.join(next, empty), { recursive: true });
            }
            if (Option.isSome(yield* lstat(target))) yield* remove(target);
            yield* fs.rename(next, target);
            onFailure(fs.remove(target, { recursive: true }));
          }).pipe(Effect.ensuring(removeQuietly(folder)));
        },
        (effect, target) => Effect.mapError(effect, orIo(`Could not write ${tilde(target)}.`)),
      ),
      editFolder: Effect.fn("AgentLibrary.editFolder")(
        function* (folder, before, files) {
          const at = (file: string) => path.join(folder, ...file.split("/"));
          const wanted = new Set(files.map((file) => file.path));
          const old = new Map(before.files.map((file) => [file.path, file]));
          for (const file of before.files) {
            if (!wanted.has(file.path)) yield* remove(at(file.path));
          }
          for (const file of files) {
            const was = old.get(file.path);
            const linked = before.links.has(file.path);
            if (linked && file.linkTo !== undefined) continue;
            const executable = file.executable === true;
            if (
              !linked &&
              was?.contentBase64 === file.contentBase64 &&
              (was.executable === true) === executable
            ) {
              continue;
            }
            const destination = at(file.path);
            if (linked) yield* remove(destination);
            const mode =
              was === undefined || linked || platform === "win32"
                ? undefined
                : before.modes.get(file.path);
            const scrap = yield* siblingFolder(destination, SCRAP_PREFIX);
            yield* Effect.gen(function* () {
              const next = path.join(scrap, "next");
              yield* fill(next, file);
              yield* fs.rename(next, destination);
            }).pipe(Effect.ensuring(removeQuietly(scrap)));
            onFailure(
              was === undefined || linked
                ? fs.remove(destination)
                : fs
                    .writeFile(destination, Buffer.from(was.contentBase64, "base64"))
                    .pipe(
                      Effect.andThen(
                        mode === undefined ? Effect.void : fs.chmod(destination, mode),
                      ),
                    ),
            );
          }
        },
        (effect, folder) => Effect.mapError(effect, orIo(`Could not write ${tilde(folder)}.`)),
      ),
      link: Effect.fn("AgentLibrary.link")(
        function* (target, at) {
          yield* fs.makeDirectory(path.dirname(at), { recursive: true });
          yield* Effect.tryPromise({
            try: () => NodeFSP.symlink(target, at, platform === "win32" ? "junction" : "dir"),
            catch: orIo(`Could not link ${tilde(at)}.`),
          });
          onFailure(fs.remove(at));
        },
        (effect, _target, at) => Effect.mapError(effect, orIo(`Could not link ${tilde(at)}.`)),
      ),
    };
    return yield* body(changes).pipe(
      Effect.tap(() => Effect.forEach(aside, discard, { discard: true })),
      Effect.tapCause(() => Effect.all(undo.toReversed(), { discard: true })),
      Effect.uninterruptible,
    );
  });

  /** Finishes what a server that stopped halfway through a change left in these folders. */
  const recover = Effect.fn("AgentLibrary.recover")(function* (folders: Folders) {
    const listed = (folder: string, recursive: boolean) =>
      fs.readDirectory(folder, { recursive }).pipe(
        Effect.map((entries) => entries.map((entry) => path.join(folder, entry))),
        Effect.orElseSucceed((): Array<string> => []),
      );
    const bringBack = Effect.fnUntraced(function* (leftover: string, isSkill: boolean) {
      const [, scrap, pid] = LEFTOVER.exec(path.basename(leftover)) ?? [];
      // Changes hold the lock, so a leftover of this process is never one still in use.
      if (pid !== undefined && Number(pid) !== process.pid && isProcessAlive(Number(pid))) return;
      if (scrap === undefined) {
        for (const kept of yield* fs.readDirectory(leftover)) {
          const target = path.join(path.dirname(leftover), kept);
          if (Option.isNone(yield* lstat(target))) {
            yield* fs.rename(path.join(leftover, kept), target);
          } else if (isSkill && !(yield* fs.exists(path.join(target, "SKILL.md")))) {
            return;
          }
        }
      }
      yield* fs.remove(leftover, { recursive: true });
    });
    for (const [roots, isSkill] of [
      [skillRoots(folders), true],
      [HARNESSES.flatMap((harness) => folders.agents[harness]), false],
    ] as const) {
      for (const root of roots) {
        for (const file of yield* listed(root, !isSkill)) {
          if (!path.basename(file).startsWith(LEFTOVER_PREFIX)) continue;
          yield* bringBack(file, isSkill).pipe(Effect.ignore({ log: true }));
        }
      }
    }
  });

  /** Whether a folder the harness reads has no file for the agent yet. */
  const lacksAgentFile = (
    folders: Folders,
    agent: LibraryAgent,
    files: ReadonlyArray<AgentFileOnDisk>,
  ) =>
    HARNESSES.some(
      (harness) =>
        agent[harness] !== undefined &&
        folders.agents[harness].some((root) => !files.some((file) => file.root === root)),
    );

  /** An Antigravity agent may have a folder to itself, which goes with it when nothing else is in it. */
  const removeAgentFile = Effect.fn("AgentLibrary.removeAgentFile")(function* (
    changes: Changes,
    file: AgentFileOnDisk,
  ) {
    const folder = path.dirname(file.path);
    const nested = file.harness === "antigravity" && folder !== file.root;
    const alone =
      nested &&
      (yield* fs
        .readDirectory(folder)
        .pipe(Effect.mapError(orIo(`Could not read ${tilde(folder)}.`)))).length === 1;
    yield* changes.remove(alone ? folder : file.path);
  });

  const writeAgent = Effect.fn("AgentLibrary.writeAgent")(function* (
    changes: Changes,
    folders: Folders,
    current: AgentOnDisk | undefined,
    agent: LibraryAgent,
  ) {
    const skills = agent.skills.length === 0 ? new Map() : yield* locateSkills(folders);
    const missing = agent.skills.filter((name) => !skills.has(name));
    if (missing.length > 0) {
      return yield* failure("invalid", `This machine has no skill named ${missing.join(", ")}.`);
    }
    const skillPaths = agent.skills.map((name) =>
      path.join((skills.get(name) as SkillOnDisk).namedFolder, "SKILL.md"),
    );
    for (const harness of HARNESSES) {
      const options = agent[harness];
      if (options === undefined) continue;
      const file: AgentFile = {
        name: agent.name,
        description: agent.description,
        prompt: agent.prompt,
        skillPaths,
        options: options as AgentFile["options"],
      };
      const own = current?.files.filter((candidate) => candidate.harness === harness) ?? [];
      for (const root of folders.agents[harness]) {
        const existing = own.find((candidate) => candidate.root === root);
        const target =
          existing?.path ??
          path.join(root, `${agent.name}${harness === "codex" ? ".toml" : ".md"}`);
        if (existing === undefined && Option.isSome(yield* lstat(target))) {
          return yield* failure("invalid", `${tilde(target)} already holds something else.`);
        }
        // A new home gets a copy of another home's file, comments included.
        const base = existing ?? own[0];
        const previous = base && Option.getOrUndefined(yield* readText(base.path));
        const text = yield* Effect.try({
          try: () => renderAgentFile(harness, file, yaml, previous),
          catch: (cause) =>
            failure("invalid", `The ${HARNESS_LABELS[harness]} settings cannot be written.`, cause),
        });
        const back = parseAgentFile(harness, text, agent.name, yaml);
        if (back === undefined || canonicalJson(back) !== canonicalJson(file)) {
          return yield* failure(
            "invalid",
            `The ${HARNESS_LABELS[harness]} settings hold a value its file cannot keep.`,
          );
        }
        if (existing === undefined || text !== previous) yield* changes.write(target, text);
      }
    }
    for (const file of current?.files ?? []) {
      if (agent[file.harness] === undefined) yield* removeAgentFile(changes, file);
    }
  });

  /** Points agents that name the skill at its new folder. */
  const rewriteSkillPaths = Effect.fn("AgentLibrary.rewriteSkillPaths")(function* (
    changes: Changes,
    folders: Folders,
    name: string,
    skillPath: string,
  ) {
    for (const agent of (yield* readAgents(folders)).values()) {
      for (const { harness, path: file, foreign, file: parsed } of agent.files) {
        const skillPaths = parsed.skillPaths.map((current) =>
          skillNameOfPath(current) === name ? skillPath : current,
        );
        if (
          parsed.problem !== undefined ||
          skillPaths.join("\n") === parsed.skillPaths.join("\n")
        ) {
          continue;
        }
        if (foreign) {
          for (const used of parsed.skillPaths) {
            if (skillNameOfPath(used) !== name || Option.isSome(yield* lstat(used))) continue;
            return yield* failure(
              "invalid",
              `${tilde(file)} reads ${name} from ${tilde(used)} and is not T3 Code's to change, so the skill has to stay there.`,
            );
          }
          continue;
        }
        const text = yield* readText(file);
        if (Option.isNone(text)) continue;
        yield* changes.write(file, renderSkillPaths(harness, parsed, skillPaths, yaml, text.value));
      }
    }
  });

  const writeSkill = Effect.fn("AgentLibrary.writeSkill")(function* (
    changes: Changes,
    folders: Folders,
    current: SkillOnDisk | undefined,
    skill: LibrarySkill,
    /** The copy the files come from, when one of several is kept. */
    kept?: string,
  ) {
    const { name } = skill;
    const wanted = new Set(skill.harnesses);
    const moved =
      current === undefined ||
      current.harnesses.length !== wanted.size ||
      current.harnesses.some((harness) => !wanted.has(harness));
    const sharedPlace = path.join(folders.shared, name);
    const target =
      current !== undefined && (!moved || !current.owned)
        ? current.folder
        : wanted.size === HARNESSES.length
          ? sharedPlace
          : path.join(folders.store, name);
    const codexSeesShared =
      target === sharedPlace || (!moved && current?.places.has(sharedPlace) === true);
    const links = new Set(
      HARNESSES.filter(
        (harness) => wanted.has(harness) && !(harness === "codex" && codexSeesShared),
      )
        .flatMap((harness) => folders.skills[harness].map((root) => path.join(root, name)))
        .filter((place) => place !== target),
    );
    // Without any link the library would lose sight of a folder that is not in one of its own.
    if (current?.owned === false && links.size === 0 && !codexSeesShared) {
      links.add(path.join(folders.store, name));
    }
    if (moved) {
      // Two harnesses can read one folder, through a link the user made between them.
      const seen = harnessesSeeing(folders, new Set([target, ...links]), name);
      if (seen.length !== wanted.size) {
        return yield* failure(
          "invalid",
          `${seen.map((harness) => HARNESS_LABELS[harness]).join(" and ")} read the same skills folder here, so they can only be chosen together.`,
        );
      }
    }
    for (const place of [target, ...links]) {
      if (place === current?.folder || current?.places.has(place) === true) continue;
      const info = yield* lstat(place);
      if (Option.isNone(info)) continue;
      // Of the links that lead to no skill, only one of ours whose folder is gone may be replaced.
      const leadsTo =
        info.value.type === "SymbolicLink"
          ? path.resolve(
              path.dirname(place),
              yield* fs
                .readLink(place)
                .pipe(Effect.mapError(orIo(`Could not read ${tilde(place)}.`))),
            )
          : undefined;
      if (leadsTo !== sharedPlace && leadsTo !== path.join(folders.store, name)) {
        return yield* failure("invalid", `${tilde(place)} already holds something else.`);
      }
    }
    // A copy from Windows cannot say which files are executable, so those that were stay so.
    const read =
      current && (yield* readSkillFiles((current.owned ? kept : undefined) ?? current.folder));
    const before: SkillFiles =
      read !== undefined && read.problem === undefined
        ? read
        : { files: [], links: new Map(), emptyFolders: [], modes: new Map() };
    const executable = new Set(
      before.files.flatMap((file) => (file.executable === true ? [file.path] : [])),
    );
    const contents = new Map(skill.files.map((file) => [file.path, file.contentBase64]));
    const files = skill.files.map((file): PlacedFile => {
      const linkTo = before.links.get(file.path);
      return {
        ...file,
        executable: file.executable ?? executable.has(file.path),
        mode: before.modes.get(file.path),
        // Unless the edit made the two differ.
        linkTo:
          linkTo !== undefined && contents.get(linkTo) === file.contentBase64 ? linkTo : undefined,
      };
    });
    if (current?.owned === false) yield* changes.editFolder(target, before, files);
    else yield* changes.placeFolder(target, files, before.emptyFolders);
    for (const place of links) {
      if (Option.isSome(yield* lstat(place))) {
        const leadsTo = yield* fs.realPath(place).pipe(Effect.option);
        if (Option.isSome(leadsTo) && leadsTo.value === target) continue;
        yield* changes.remove(place);
      }
      yield* changes.link(target, place);
    }
    // The old folder is one of these places, unless it was never ours to move.
    for (const place of (moved ? current?.places : current?.strays) ?? []) {
      if (place !== target && !links.has(place)) yield* changes.remove(place);
    }
    const namedFolder =
      path.basename(target) === name
        ? target
        : ((moved ? [...links][0] : current?.namedFolder) ?? target);
    yield* rewriteSkillPaths(changes, folders, name, path.join(namedFolder, "SKILL.md"));
  });

  /** Clients hold each open folder's skill list; queueing a rescan of those is cheap. */
  const refreshSkillLists = Effect.fn("AgentLibrary.refreshSkillLists")(function* () {
    const providers = yield* registry.getProviders;
    const cwds = new Set(
      providers.flatMap((provider) =>
        (provider.workspaceSnapshots ?? []).map((snapshot) => snapshot.cwd),
      ),
    );
    yield* Effect.forEach(cwds, registry.rescanWorkspace, { discard: true });
  });

  /** The item on disk under a name, with its digest. */
  const readItem = Effect.fn("AgentLibrary.readItem")(function* (
    folders: Folders,
    kind: LibraryItemKind,
    name: string,
  ) {
    if (kind === "agent") {
      const agent = (yield* readAgents(folders)).get(name);
      return agent && { kind, agent, digest: agentDigest(agent.agent), problem: agent.problem };
    }
    const skill = (yield* locateSkills(folders)).get(name);
    if (skill === undefined) return undefined;
    const { problem, copies, ...content } = yield* readSkill(skill);
    return { kind: "skill" as const, skill, ...content, problem, copies };
  });

  const save = Effect.fn("AgentLibrary.save")(function* (input: LibraryPutInput) {
    const { kind } = input.item;
    const name = input.item.kind === "agent" ? input.item.agent.name : input.item.skill.name;
    if (input.updatedAt !== undefined && Number.isNaN(Date.parse(input.updatedAt))) {
      return yield* failure("invalid", "The time of the edit is not valid.");
    }
    let item = input.item;
    let digest: string;
    if (item.kind === "agent") {
      const agent = normalizeAgent(item.agent);
      if (!HARNESSES.some((harness) => agent[harness] !== undefined)) {
        return yield* failure("invalid", "Choose at least one harness for the agent.");
      }
      if (startsWithSkillBlock(agent.prompt)) {
        return yield* failure("invalid", "Name the agent's skills in its skill list instead.");
      }
      item = { kind: "agent", agent };
      digest = agentDigest(agent);
    } else {
      const checked = normalizeSkillFiles(item.skill.files);
      if ("problem" in checked) return yield* failure("invalid", checked.problem);
      const badSource = item.skill.source && sourceProblem(item.skill.source);
      if (badSource !== undefined) return yield* failure("invalid", badSource);
      const harnesses = HARNESSES.filter(
        (harness) => item.kind === "skill" && item.skill.harnesses.includes(harness),
      );
      item = { kind: "skill", skill: { ...item.skill, files: checked.files, harnesses } };
      digest = skillDigest(item.skill);
    }
    const folders = yield* findFolders();
    const current = yield* readItem(folders, kind, name);
    // Copies that differ may be replaced by one, which the digest shows was chosen knowing them all.
    const canReplace = current?.kind === "skill" && current.copies !== undefined;
    if (current?.problem !== undefined && !canReplace) {
      return yield* failure("read-only", current.problem);
    }
    const identical = current?.digest === digest;
    const upToDate = identical && !canReplace;
    if (!identical && (current?.digest ?? null) !== input.expectedDigest) {
      return yield* failure(
        "changed",
        current === undefined
          ? `${name} is no longer on this machine.`
          : input.expectedDigest === null
            ? `This machine already has ${kind === "agent" ? "an agent" : "a skill"} named ${name}.`
            : `${name} changed on this machine since you opened it.`,
      );
    }
    const sync = yield* readSync();
    const key = itemKey(kind, name);
    const tombstone = sync.tombstones[key];
    if (
      tombstone !== undefined &&
      input.updatedAt !== undefined &&
      Date.parse(input.updatedAt) <= Date.parse(tombstone.updatedAt)
    ) {
      return yield* failure("changed", `${name} was removed after this edit.`);
    }
    const known = sync.items[key];
    if (
      known !== undefined &&
      input.updatedAt !== undefined &&
      Date.parse(input.updatedAt) < Date.parse(known.updatedAt)
    ) {
      return yield* failure("changed", `This machine has a newer edit of ${name}.`);
    }
    const record: LibrarySyncRecord = {
      scope: input.scope,
      updatedAt: input.updatedAt ?? (yield* stampAfter(tombstone?.updatedAt, known?.updatedAt)),
      digest,
    };
    const { [key]: _cleared, ...tombstones } = sync.tombstones;
    yield* withChanges(
      Effect.fnUntraced(function* (changes) {
        if (item.kind === "agent") {
          const existing = current?.kind === "agent" ? current.agent : undefined;
          if (!identical || lacksAgentFile(folders, item.agent, existing?.files ?? [])) {
            yield* writeAgent(changes, folders, existing, item.agent);
          }
        } else {
          const found = current?.kind === "skill" ? current : undefined;
          const existing = found?.skill;
          if (!upToDate) {
            const kept = found?.copies?.findIndex((copy) => copy.digest === digest) ?? -1;
            yield* writeSkill(changes, folders, existing, item.skill, existing?.copies[kept]);
          }
          yield* writeLockEntry(changes, folders, name, item.skill.source);
        }
        yield* writeSync(changes, {
          ...sync,
          items: { ...sync.items, [key]: record },
          tombstones,
        });
      }),
    );
    if (kind === "skill" && !upToDate) yield* refreshSkillLists();
    return { digest, sync: record };
  });

  const put = Effect.fn("AgentLibrary.put")(function* (input: LibraryPutInput) {
    return yield* lock.withPermits(1)(save(input));
  });

  const remove = Effect.fn("AgentLibrary.remove")(function* (input: LibraryRemoveInput) {
    const { kind, name } = input;
    if (input.tombstone && (input.tombstone.kind !== kind || input.tombstone.name !== name)) {
      return yield* failure("invalid", "The removal names another item.");
    }
    if (input.tombstone && Number.isNaN(Date.parse(input.tombstone.updatedAt))) {
      return yield* failure("invalid", "The time of the removal is not valid.");
    }
    const folders = yield* findFolders();
    const current = yield* readItem(folders, kind, name);
    // A copied removal is done when the item is already gone, but is still remembered.
    if (current === undefined && input.tombstone === undefined) {
      return yield* failure("not-found", `This machine has no ${kind} named ${name}.`);
    }
    // Whatever else is wrong with an item, it can still be deleted.
    if (
      current?.kind === "agent" &&
      current.problem !== undefined &&
      current.agent.files.some((file) => file.foreign)
    ) {
      return yield* failure("read-only", current.problem);
    }
    if (current?.kind === "skill") {
      for (const folder of current.skill.copies) {
        // Of a checkout somewhere else, only the link to it goes.
        if (!current.skill.places.has(folder)) continue;
        if (Option.isSome(yield* lstat(path.join(folder, ".git")))) {
          return yield* failure("read-only", GIT_CHECKOUT);
        }
      }
    }
    if (current !== undefined && current.digest !== input.expectedDigest) {
      return yield* failure("changed", `${name} changed on this machine since you opened it.`);
    }
    if (kind === "skill" && current !== undefined) {
      const users = [...(yield* readAgents(folders)).values()].filter((agent) =>
        agent.agent.skills.includes(name),
      );
      if (users.length > 0) {
        return yield* failure(
          "invalid",
          `${name} is used by ${users.map((agent) => agent.name).join(", ")}. Take it off first.`,
        );
      }
    }
    const sync = yield* readSync();
    const key = itemKey(kind, name);
    const { [key]: record, ...items } = sync.items;
    if (
      record !== undefined &&
      input.tombstone !== undefined &&
      Date.parse(input.tombstone.updatedAt) < Date.parse(record.updatedAt)
    ) {
      return yield* failure("changed", `${name} was edited on this machine after that removal.`);
    }
    const scope: LibrarySyncScope | undefined = record?.scope;
    const tombstone =
      input.tombstone ??
      (scope !== undefined && scope.kind !== "machine" && isItemName(name)
        ? { kind, name, scope, updatedAt: yield* stampAfter(record?.updatedAt) }
        : undefined);
    yield* withChanges(
      Effect.fnUntraced(function* (changes) {
        if (current?.kind === "agent") {
          for (const file of current.agent.files) yield* removeAgentFile(changes, file);
        }
        if (current?.kind === "skill") {
          for (const place of current.skill.places) yield* changes.remove(place);
          yield* writeLockEntry(changes, folders, name, null);
        }
        yield* writeSync(changes, {
          ...sync,
          items,
          tombstones:
            tombstone === undefined ? sync.tombstones : { ...sync.tombstones, [key]: tombstone },
        });
      }),
    );
    if (kind === "skill") yield* refreshSkillLists();
  }, lock.withPermits(1));

  // ── Reading ───────────────────────────────────────────────────────────────

  const list = Effect.gen(function* () {
    const folders = yield* findFolders();
    yield* recover(folders);
    const sync = yield* readSync();
    const agents = [...(yield* readAgents(folders)).values()];
    const skills = [...(yield* locateSkills(folders)).values()];
    const lockFile = yield* readLock(folders);
    const byName = (a: { readonly name: string }, b: { readonly name: string }) =>
      a.name < b.name ? -1 : 1;
    const syncOf = (kind: LibraryItemKind, name: string) => {
      const record = sync.items[itemKey(kind, name)];
      return record === undefined ? {} : { sync: record };
    };
    return {
      agents: agents
        .map(({ name, agent, harnesses, problem }): LibraryAgentEntry => ({
          name,
          description: agent.description,
          digest: agentDigest(agent),
          harnesses,
          skills: agent.skills,
          ...syncOf("agent", name),
          ...(problem === undefined ? {} : { problem }),
        }))
        .sort(byName),
      skills: (yield* Effect.forEach(
        skills,
        (skill) =>
          readSkill(skill).pipe(
            Effect.map(({ description, digest, copies, problem }): LibrarySkillEntry => {
              const from = sourceOf(lockFile, skill.name);
              return {
                name: skill.name,
                description,
                digest,
                harnesses: skill.harnesses,
                usedBy: agents
                  .filter(({ agent }) =>
                    (agent.skills as ReadonlyArray<string>).includes(skill.name),
                  )
                  .map((agent) => agent.name)
                  .sort(),
                ...syncOf("skill", skill.name),
                ...(from === undefined ? {} : { source: from }),
                ...(copies === undefined ? {} : { copies }),
                ...(problem === undefined ? {} : { problem }),
              };
            }),
          ),
        { concurrency: 8 },
      )).sort(byName),
      tombstones: Object.values(sync.tombstones),
    } satisfies LibraryListResult;
  }).pipe(lock.withPermits(1), Effect.withSpan("AgentLibrary.list"));

  const get = Effect.fn("AgentLibrary.get")(function* (input: LibraryGetInput) {
    const folders = yield* findFolders();
    const found = yield* readItem(folders, input.kind, input.name);
    if (found === undefined) {
      return yield* failure("not-found", `This machine has no ${input.kind} named ${input.name}.`);
    }
    if (found.kind === "agent") {
      const { agent } = found.agent;
      if (!isLibraryAgent(agent)) {
        return yield* failure("read-only", found.problem ?? "The agent's files cannot be read.");
      }
      return { item: { kind: "agent" as const, agent }, digest: found.digest };
    }
    const { name, harnesses, copies, folder: first } = found.skill;
    if (!isItemName(name) || (found.problem !== undefined && input.copy === undefined)) {
      return yield* failure("read-only", found.problem ?? "The skill's files cannot be read.");
    }
    const folder =
      input.copy === undefined ? first : copies.find((copy) => tilde(copy) === input.copy);
    if (folder === undefined) {
      return yield* failure("changed", `${name} is no longer in ${input.copy}.`);
    }
    const read = yield* readSkillFiles(folder);
    if (read.problem !== undefined) return yield* failure("read-only", read.problem);
    const from = sourceOf(yield* readLock(folders), name);
    return {
      item: {
        kind: "skill" as const,
        skill: { name, files: read.files, harnesses, ...(from ? { source: from } : {}) },
      },
      digest: found.digest,
    };
  }, lock.withPermits(1));

  const resolveForThread = Effect.fn("AgentLibrary.resolveForThread")(function* (input: {
    readonly driverKind: string;
    readonly instanceId: ProviderInstanceId;
    readonly name: string;
  }) {
    const harness = HARNESS_OF_DRIVER.get(input.driverKind);
    if (harness === undefined) {
      return yield* failure(
        "invalid",
        "Only Claude, Codex and Antigravity threads run as an agent.",
      );
    }
    const label = HARNESS_LABELS[harness];
    const folders = yield* findFolders();
    const own = folders.instanceAgents.get(input.instanceId);
    const found =
      own?.harness === harness
        ? (yield* readAgents({
            ...folders,
            agents: { claude: [], codex: [], antigravity: [], [harness]: [own.folder] },
          })).get(input.name)
        : undefined;
    const lead = found?.files[0];
    if (found === undefined || lead === undefined) {
      return yield* failure("not-found", `${label} has no agent named ${input.name} here.`);
    }
    if (lead.file.problem !== undefined) {
      return yield* failure("invalid", `${tilde(lead.path)}: ${lead.file.problem}`);
    }
    const names = lead.file.skillPaths.map(skillNameOfPath);
    const skills =
      names.length === 0 ? new Map<string, SkillOnDisk>() : yield* locateSkills(folders);
    const missing = names.filter((name) => !skills.has(name));
    if (missing.length > 0) {
      return yield* failure(
        "invalid",
        `The agent ${input.name} needs the skill ${missing.join(", ")}, which is not on this machine.`,
      );
    }
    const agent = {
      ...found.agent,
      description: lead.file.description,
      skills: names,
      prompt: promptWithSkills(
        lead.file.prompt,
        [...skills.values()].length === 0
          ? []
          : names.map((name) => path.join(skills.get(name)!.namedFolder, "SKILL.md")),
      ),
    };
    if (!isLibraryAgent(agent)) {
      return yield* failure("invalid", found.problem ?? `The agent ${input.name} cannot be used.`);
    }
    return agent;
  }, lock.withPermits(1));

  // ── GitHub ────────────────────────────────────────────────────────────────

  const installSkill = Effect.fn("AgentLibrary.installSkill")(function* (
    input: LibraryInstallSkillInput,
  ) {
    const downloaded = yield* source.download(input.source);
    return yield* put({
      item: {
        kind: "skill",
        skill: { name: input.name, harnesses: input.harnesses, ...downloaded },
      },
      scope: input.scope,
      expectedDigest: input.expectedDigest,
    });
  });

  const checkUpdates = Effect.gen(function* () {
    const folders = yield* findFolders();
    const lockFile = yield* readLock(folders);
    const groups = new Map<string, Array<{ name: string; source: LibrarySkillSource }>>();
    for (const name of (yield* locateSkills(folders)).keys()) {
      const from = sourceOf(lockFile, name);
      if (from === undefined) continue;
      const key = `${from.repository}\n${from.ref ?? ""}`;
      groups.set(key, [...(groups.get(key) ?? []), { name, source: from }]);
    }
    const checked = yield* Effect.forEach(
      groups.values(),
      (skills) => {
        const { repository, ref } = skills[0]!.source;
        return source.latest(repository, ref).pipe(
          Effect.map(({ commit, folders: trees }) => ({
            updates: skills.flatMap(({ name, source: from }) => {
              const treeHash = trees.get(from.path);
              return treeHash === undefined || treeHash === from.treeHash
                ? []
                : [{ name, source: { ...from, commit, treeHash } }];
            }),
            failures: skills.flatMap(({ name, source: from }) =>
              trees.has(from.path)
                ? []
                : [{ repository, message: `${name} is no longer in ${repository}.` }],
            ),
          })),
          Effect.catch((error) =>
            Effect.succeed({ updates: [], failures: [{ repository, message: error.message }] }),
          ),
        );
      },
      { concurrency: 4 },
    );
    return {
      updates: checked.flatMap(({ updates }) => updates),
      failures: checked.flatMap(({ failures }) => failures),
    } satisfies LibraryCheckUpdatesResult;
  }).pipe(Effect.withSpan("AgentLibrary.checkUpdates"));

  // The harnesses read these folders themselves, so a skill must not wait for the library to open.
  yield* findFolders().pipe(Effect.flatMap(recover), Effect.ignore({ log: true }));

  return AgentLibrary.of({
    list,
    get,
    put,
    remove,
    inspectSource: source.inspect,
    installSkill,
    checkUpdates,
    resolveForThread,
  });
});

export const layer = Layer.effect(AgentLibrary, make);
