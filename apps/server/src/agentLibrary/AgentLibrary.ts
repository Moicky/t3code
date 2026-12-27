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
} from "@t3tools/contracts/providerInstance";
import {
  ClaudeSettings,
  CodexSettings,
  resolveProviderInstanceEnabled,
} from "@t3tools/contracts/settings";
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

import * as ServerConfig from "../config.ts";
import {
  antigravityUserSkillDirectories,
  resolveAntigravityUserHome,
} from "../provider/Drivers/AntigravitySkills.ts";
import { resolveClaudeHomePath } from "../provider/Drivers/ClaudeHome.ts";
import { resolveCodexHomeLayout } from "../provider/Drivers/CodexHomeLayout.ts";
import { deriveProviderInstanceConfigMap } from "../provider/ProviderInstanceRegistryHydration.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  type AgentFile,
  normalizeAgent,
  parseAgentFile,
  parseFrontmatter,
  promptWithSkills,
  renderAgentFile,
  skillNameOfPath,
  startsWithSkillBlock,
} from "./agentFiles.ts";
import {
  isSkillFilePath,
  badPath,
  MAX_SKILL_BYTES,
  MAX_SKILL_FILES,
  normalizeSkillFiles,
  TOO_LARGE,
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
     * The agent as a thread on `driverKind` runs it: `prompt` includes the block naming its
     * skills' files. Fails `not-found` when that harness has no such agent.
     */
    readonly resolveForThread: (input: {
      readonly driverKind: string;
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

/** Written by the OS or by running a skill, so they are no part of it. */
const IGNORED_NAMES = new Set([".DS_Store", "Thumbs.db", "__pycache__"]);
const MAX_AGENT_DEPTH = 6;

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

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value !== "object" || value === null) return JSON.stringify(value) ?? "null";
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(",")}}`;
}

/** Indented as `npx skills` writes it. */
const printJson = (value: Schema.Json) => `${JSON.stringify(value, null, 2)}\n`;

const digestOf = (value: unknown) =>
  NodeCrypto.createHash("sha256").update(canonicalJson(value)).digest("hex");
const agentDigest = (agent: unknown) => digestOf({ kind: "agent", agent });
/** Neither the executable bit, which Windows lacks, nor the source changes what a skill is. */
const skillDigest = (
  skill: { readonly name: string } & Pick<LibrarySkill, "files" | "harnesses">,
) =>
  digestOf({
    kind: "skill",
    name: skill.name,
    files: skill.files.map(({ path, contentBase64 }) => ({ path, contentBase64 })),
    harnesses: [...skill.harnesses].sort(),
  });

const itemKey = (kind: LibraryItemKind, name: string) => `${kind}:${name}`;

interface Folders {
  /** `~/.agents/skills`: Codex and other tools read it. */
  readonly shared: string;
  /** `~/.agents/skills-store`: no harness reads it. */
  readonly store: string;
  readonly skills: Record<LibraryHarness, ReadonlyArray<string>>;
  readonly agents: Record<LibraryHarness, ReadonlyArray<string>>;
  readonly lock: string;
}

interface AgentFileOnDisk {
  readonly harness: LibraryHarness;
  readonly root: string;
  readonly path: string;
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
  /** Its one real folder. */
  readonly folder: string;
  /** Whether that folder is this skill's own place in one of ours, not somewhere a link leads. */
  readonly owned: boolean;
  /** The folder as agents are told it, ending in the skill's name. */
  readonly namedFolder: string;
  readonly places: ReadonlySet<string>;
  readonly harnesses: ReadonlyArray<LibraryHarness>;
  readonly problem?: string;
}

/** File changes that are undone together when a later one fails. */
interface Changes {
  readonly write: (file: string, contents: string) => Effect.Effect<void, AgentLibraryError>;
  /** Moves a file, folder or link aside. A link's target is never touched. */
  readonly remove: (target: string) => Effect.Effect<void, AgentLibraryError>;
  /** Puts a whole folder in place at once, over the one that was there. */
  readonly placeFolder: (
    target: string,
    files: ReadonlyArray<LibrarySkillFile>,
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
    const instances = Object.values(
      yield* settings.getSettings.pipe(
        Effect.map((current): ProviderInstanceConfigMap =>
          deriveProviderInstanceConfigMap(current),
        ),
        Effect.mapError(orIo("Could not read the settings that name the providers' folders.")),
      ),
    ).filter(resolveProviderInstanceEnabled);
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
    const claudeHomes: Array<string> = [];
    const codexHomes: Array<string> = [];
    for (const instance of instances) {
      if (instance.driver === "claudeAgent") {
        const config = decodeClaudeSettings(instance.config ?? {});
        if (Option.isNone(config)) continue;
        claudeHomes.push(
          yield* resolveClaudeHomePath(config.value, {
            CLAUDE_CONFIG_DIR: variable(instance, "CLAUDE_CONFIG_DIR"),
          }).pipe(Effect.provideContext(services)),
        );
      }
      if (instance.driver === "codex") {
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
        codexHomes.push(layout.sharedHomePath);
      }
    }
    // With no instance enabled, the harness still has its usual folder.
    if (claudeHomes.length === 0) claudeHomes.push(path.join(home, ".claude"));
    if (codexHomes.length === 0) codexHomes.push(path.join(home, ".codex"));
    const gemini = path.join(resolveAntigravityUserHome(platform, environment, home), ".gemini");
    const real = (folders: ReadonlyArray<string>) =>
      Effect.map(Effect.forEach(folders, realFolder), (found) => [...new Set(found)]);
    const inHomes = (homes: ReadonlyArray<string>, name: string) =>
      real(homes.map((folder) => path.join(folder, name)));
    const agentsHome = path.join(home, ".agents");
    const xdgState = environment.XDG_STATE_HOME?.trim();
    return {
      shared: yield* realFolder(path.join(agentsHome, "skills")),
      store: yield* realFolder(path.join(agentsHome, "skills-store")),
      skills: {
        claude: yield* inHomes(claudeHomes, "skills"),
        codex: yield* inHomes(codexHomes, "skills"),
        antigravity: yield* real([antigravityUserSkillDirectories(path, gemini)[0]]),
      },
      agents: {
        claude: yield* inHomes(claudeHomes, "agents"),
        codex: yield* inHomes(codexHomes, "agents"),
        antigravity: yield* real([path.join(gemini, "config", "agents")]),
      },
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
    const problem = (() => {
      if (!isItemName(name)) {
        return "Its name is not made of lowercase letters, digits, dashes and underscores.";
      }
      if (broken !== undefined) return `${shown(broken)}: ${broken.file.problem}`;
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
          byName.set(file.name, [
            ...(byName.get(file.name) ?? []),
            { harness, root, path: candidate.path, file },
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
          : real.length > 1
            ? `There are separate copies in ${real.map(tilde).join(" and ")}. Keep one.`
            : undefined;
        const skill: SkillOnDisk = {
          name,
          folder,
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

  /** Every file of the skill, or why it cannot be carried whole. */
  const readSkillFiles = Effect.fn("AgentLibrary.readSkillFiles")(function* (folder: string) {
    const files: Array<LibrarySkillFile> = [];
    let bytes = 0;
    // Untraced: one span per skill is enough, not one per folder in it.
    const walk = Effect.fnUntraced(function* (
      directory: string,
      prefix: string,
    ): Effect.fn.Return<string | undefined, AgentLibraryError> {
      const entries = yield* fs
        .readDirectory(directory)
        .pipe(Effect.mapError(orIo(`Could not read ${tilde(directory)}.`)));
      for (const name of entries.sort()) {
        if (IGNORED_NAMES.has(name)) continue;
        if (name === ".git") return "It is a Git checkout, which T3 Code leaves alone.";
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
        }
        if (info.value.type === "Directory") {
          const problem = yield* walk(file, `${relative}/`);
          if (problem !== undefined) return problem;
          continue;
        }
        if (info.value.type !== "File") return `${relative} is not a regular file.`;
        bytes += Number(info.value.size);
        if (files.length >= MAX_SKILL_FILES || bytes > MAX_SKILL_BYTES) return TOO_LARGE;
        const content = yield* fs
          .readFile(file)
          .pipe(Effect.mapError(orIo(`Could not read ${tilde(file)}.`)));
        files.push({
          path: relative,
          contentBase64: Buffer.from(content).toString("base64"),
          ...(platform !== "win32" && (info.value.mode & 0o111) !== 0 ? { executable: true } : {}),
        });
      }
      return undefined;
    });
    const problem = yield* walk(folder, "");
    return problem === undefined ? normalizeSkillFiles(files) : { problem };
  });

  const readSkill = Effect.fn("AgentLibrary.readSkill")(function* (located: SkillOnDisk) {
    const read = yield* readSkillFiles(located.folder);
    const manifest = yield* readText(path.join(located.folder, "SKILL.md"));
    const fields = Option.isSome(manifest)
      ? parseFrontmatter(yaml, manifest.value)?.fields
      : undefined;
    const described = Option.getOrUndefined(decodeFields(fields))?.description;
    const problem = located.problem ?? ("problem" in read ? read.problem : undefined);
    const files = "files" in read ? read.files : [];
    const { name, harnesses } = located;
    return {
      files,
      description: typeof described === "string" ? described.trim() : "",
      digest: "files" in read ? skillDigest({ name, files, harnesses }) : "",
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

  /** Changes one skill's entry and nothing else in the lock file. `null` drops the entry. */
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
    // An entry from somewhere other than GitHub is not in the contract, so an edit leaves it be.
    if (next === undefined && known === undefined) return;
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
    const siblingFolder = Effect.fn("AgentLibrary.siblingFolder")(function* (target: string) {
      const parent = path.dirname(target);
      yield* fs.makeDirectory(parent, { recursive: true });
      return yield* fs.makeTempDirectory({ directory: parent, prefix: ".t3-library-" });
    });
    const remove: Changes["remove"] = Effect.fn("AgentLibrary.remove")(
      function* (target) {
        const folder = yield* siblingFolder(target);
        const kept = path.join(folder, path.basename(target));
        yield* fs.rename(target, kept).pipe(Effect.tapError(() => removeQuietly(folder)));
        aside.push(folder);
        onFailure(fs.rename(kept, target).pipe(Effect.andThen(removeQuietly(folder))));
      },
      (effect, target) => Effect.mapError(effect, orIo(`Could not remove ${tilde(target)}.`)),
    );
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
        function* (target, files) {
          const folder = yield* siblingFolder(target);
          const next = path.join(folder, path.basename(target));
          yield* Effect.gen(function* () {
            for (const file of files) {
              const destination = path.join(next, ...file.path.split("/"));
              yield* fs.makeDirectory(path.dirname(destination), { recursive: true });
              yield* fs.writeFile(destination, Buffer.from(file.contentBase64, "base64"));
              if (file.executable === true && platform !== "win32") {
                yield* fs.chmod(destination, 0o755);
              }
            }
            if (Option.isSome(yield* lstat(target))) yield* remove(target);
            yield* fs.rename(next, target);
            onFailure(fs.remove(target, { recursive: true }));
          }).pipe(Effect.ensuring(removeQuietly(folder)));
        },
        (effect, target) => Effect.mapError(effect, orIo(`Could not write ${tilde(target)}.`)),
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
      Effect.tap(() => Effect.forEach(aside, removeQuietly, { discard: true })),
      Effect.tapCause(() => Effect.all(undo.toReversed(), { discard: true })),
      Effect.uninterruptible,
    );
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
      const text = yield* Effect.try({
        try: () => renderAgentFile(harness, file, yaml),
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
      for (const root of folders.agents[harness]) {
        const existing = current?.files.find(
          (candidate) => candidate.harness === harness && candidate.root === root,
        );
        const target =
          existing?.path ??
          path.join(root, `${agent.name}${harness === "codex" ? ".toml" : ".md"}`);
        if (existing === undefined && Option.isSome(yield* lstat(target))) {
          return yield* failure("invalid", `${tilde(target)} already holds something else.`);
        }
        yield* changes.write(target, text);
      }
    }
    for (const file of current?.files ?? []) {
      if (agent[file.harness] === undefined) yield* changes.remove(file.path);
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
      for (const { harness, path: file, file: parsed } of agent.files) {
        const skillPaths = parsed.skillPaths.map((current) =>
          skillNameOfPath(current) === name ? skillPath : current,
        );
        if (
          parsed.problem !== undefined ||
          skillPaths.join("\n") === parsed.skillPaths.join("\n")
        ) {
          continue;
        }
        yield* changes.write(file, renderAgentFile(harness, { ...parsed, skillPaths }, yaml));
      }
    }
  });

  const writeSkill = Effect.fn("AgentLibrary.writeSkill")(function* (
    changes: Changes,
    folders: Folders,
    current: SkillOnDisk | undefined,
    skill: LibrarySkill,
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
      const info = yield* lstat(place);
      if (
        Option.isSome(info) &&
        info.value.type !== "SymbolicLink" &&
        !current?.places.has(place)
      ) {
        return yield* failure("invalid", `${tilde(place)} already holds something else.`);
      }
    }
    // A copy from Windows cannot say which files are executable, so those that were stay so.
    const executable = new Set<string>();
    if (current !== undefined) {
      const before = yield* readSkillFiles(current.folder);
      for (const file of "files" in before ? before.files : []) {
        if (file.executable === true) executable.add(file.path);
      }
    }
    yield* changes.placeFolder(
      target,
      skill.files.map((file) => ({
        ...file,
        executable: file.executable ?? executable.has(file.path),
      })),
    );
    for (const place of links) {
      if (Option.isSome(yield* lstat(place))) {
        const leadsTo = yield* fs.realPath(place).pipe(Effect.option);
        if (Option.isSome(leadsTo) && leadsTo.value === target) continue;
        yield* changes.remove(place);
      }
      yield* changes.link(target, place);
    }
    if (moved) {
      // The old folder is one of these places, unless it was never ours to move.
      for (const place of current?.places ?? []) {
        if (place !== target && !links.has(place)) yield* changes.remove(place);
      }
    }
    const namedFolder = path.basename(target) === name ? target : (current?.namedFolder ?? target);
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
    const content = yield* readSkill(skill);
    return { kind: "skill" as const, skill, ...content, problem: content.problem };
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
    if (current?.problem !== undefined) return yield* failure("read-only", current.problem);
    const identical = current?.digest === digest;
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
    const record: LibrarySyncRecord = {
      scope: input.scope,
      updatedAt:
        input.updatedAt ?? (yield* stampAfter(tombstone?.updatedAt, sync.items[key]?.updatedAt)),
      digest,
    };
    const { [key]: _cleared, ...tombstones } = sync.tombstones;
    yield* withChanges(
      Effect.fnUntraced(function* (changes) {
        if (item.kind === "agent") {
          const existing = current?.kind === "agent" ? current.agent : undefined;
          if (!identical) yield* writeAgent(changes, folders, existing, item.agent);
        } else {
          const existing = current?.kind === "skill" ? current.skill : undefined;
          if (!identical) yield* writeSkill(changes, folders, existing, item.skill);
          yield* writeLockEntry(changes, folders, name, item.skill.source);
        }
        yield* writeSync(changes, {
          ...sync,
          items: { ...sync.items, [key]: record },
          tombstones,
        });
      }),
    );
    if (kind === "skill" && !identical) yield* refreshSkillLists();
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
    const folders = yield* findFolders();
    const current = yield* readItem(folders, kind, name);
    // A copied removal is done when the item is already gone, but is still remembered.
    if (current === undefined && input.tombstone === undefined) {
      return yield* failure("not-found", `This machine has no ${kind} named ${name}.`);
    }
    if (current?.problem !== undefined) return yield* failure("read-only", current.problem);
    if (current !== undefined && current.digest !== input.expectedDigest) {
      return yield* failure("changed", `${name} changed on this machine since you opened it.`);
    }
    if (kind === "skill" && input.tombstone === undefined) {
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
    const scope: LibrarySyncScope | undefined = record?.scope;
    const tombstone =
      input.tombstone ??
      (scope !== undefined && scope.kind !== "machine" && isItemName(name)
        ? { kind, name, scope, updatedAt: yield* stampAfter(record?.updatedAt) }
        : undefined);
    yield* withChanges(
      Effect.fnUntraced(function* (changes) {
        if (current?.kind === "agent") {
          for (const file of current.agent.files) {
            // An Antigravity agent folder holds only its agent.
            const nested = file.harness === "antigravity" && path.dirname(file.path) !== file.root;
            const alone = nested && (yield* names(path.dirname(file.path))).length === 1;
            yield* changes.remove(alone ? path.dirname(file.path) : file.path);
          }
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
            // One unreadable skill must not hide the others.
            Effect.catch((error) =>
              Effect.succeed({ description: "", digest: "", problem: error.message }),
            ),
            Effect.map(({ description, digest, problem }): LibrarySkillEntry => {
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
    const { name, harnesses } = found.skill;
    if (!isItemName(name) || found.files.length === 0) {
      return yield* failure("read-only", found.problem ?? "The skill's files cannot be read.");
    }
    const from = sourceOf(yield* readLock(folders), name);
    return {
      item: {
        kind: "skill" as const,
        skill: { name, files: found.files, harnesses, ...(from ? { source: from } : {}) },
      },
      digest: found.digest,
    };
  }, lock.withPermits(1));

  const resolveForThread = Effect.fn("AgentLibrary.resolveForThread")(function* (input: {
    readonly driverKind: string;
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
    const found = (yield* readAgents(folders)).get(input.name);
    // What this harness's own file says, even when another harness's differs.
    const own = found?.files.find((file) => file.harness === harness);
    if (found === undefined || own === undefined) {
      return yield* failure("not-found", `${label} has no agent named ${input.name} here.`);
    }
    if (own.file.problem !== undefined) {
      return yield* failure("invalid", `${tilde(own.path)}: ${own.file.problem}`);
    }
    const names = own.file.skillPaths.map(skillNameOfPath);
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
      description: own.file.description,
      skills: names,
      prompt: promptWithSkills(
        own.file.prompt,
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
