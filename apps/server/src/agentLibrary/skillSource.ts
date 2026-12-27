/**
 * Reads skills from GitHub with git. Files come out of git's object store and are never checked
 * out, so no hook, filter, submodule or script of the repository runs.
 */
import {
  AgentLibraryError,
  type LibraryInspectSourceInput,
  LibraryItemName,
  type LibrarySkillFile,
  type LibrarySkillSource,
  type LibrarySourceSkill,
} from "@t3tools/contracts/agentLibrary";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as VcsProcess from "../vcs/VcsProcess.ts";
import { parseFrontmatter, type Yaml } from "./agentFiles.ts";
import {
  isIgnoredSkillFile,
  isSkillFilePath,
  MAX_SKILL_BYTES,
  MAX_SKILL_FILES,
  normalizeSkillFiles,
  TOO_LARGE,
} from "./skillFiles.ts";

/** Where `owner/repo` is fetched from. Tests point it at a folder. */
export const GitHubUrl = Context.Reference<string>("t3/agentLibrary/skillSource/GitHubUrl", {
  defaultValue: () => "https://github.com",
});

const FETCH_TIMEOUT_MS = 120_000;
const MAX_TREE_BYTES = 64 * 1024 * 1024;
const GIT_ENV = {
  GCM_INTERACTIVE: "never",
  GIT_ASKPASS: "",
  GIT_TERMINAL_PROMPT: "0",
  SSH_ASKPASS: "",
  SSH_ASKPASS_REQUIRE: "never",
} satisfies NodeJS.ProcessEnv;

const REPOSITORY = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,99}\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;
const REF = /^(?!.*(?:\.\.|\/\/|\/$|\.$|\.lock$))[A-Za-z0-9_][A-Za-z0-9_./+#-]{0,250}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const isItemName = Schema.is(LibraryItemName);

/** Why git must not be given this source, or undefined when every part is plain. */
export function sourceProblem(source: LibrarySkillSource): string | undefined {
  if (!REPOSITORY.test(source.repository)) return "The repository must be owner/repo on GitHub.";
  if (source.ref !== undefined && !REF.test(source.ref)) return "The branch or tag is not valid.";
  if (source.commit !== undefined && !COMMIT.test(source.commit)) return "The commit is not valid.";
  if (source.path !== "" && !isSkillFilePath(source.path))
    return "The skill's folder is not valid.";
  return undefined;
}

interface TreeEntry {
  readonly mode: string;
  readonly oid: string;
  readonly path: string;
}

interface Snapshot {
  readonly commit: string;
  /** Folder path to its tree SHA; the root is "". */
  readonly folders: ReadonlyMap<string, string>;
  readonly files: ReadonlyArray<TreeEntry>;
  readonly sizes: (
    oids: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyMap<string, number>, AgentLibraryError>;
  readonly contents: (
    oids: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyMap<string, Buffer>, AgentLibraryError>;
}

const inFolder = (folder: string) => (file: { readonly path: string }) =>
  folder === "" || file.path.startsWith(`${folder}/`);
const relativeTo = (folder: string, file: string) =>
  folder === "" ? file : file.slice(folder.length + 1);

/** The files a skill in this folder would have. */
const filesIn = (snapshot: Snapshot, folder: string) =>
  snapshot.files.filter(
    (file) => inFolder(folder)(file) && !isIgnoredSkillFile(relativeTo(folder, file.path)),
  );

/** The repository path a link leads to, or undefined when it leaves the repository. */
function linkTarget(link: string, target: string): string | undefined {
  if (target.startsWith("/")) return undefined;
  const parts = link.split("/").slice(0, -1);
  for (const part of target.split("/")) {
    if (part === "..") {
      if (parts.pop() === undefined) return undefined;
    } else if (part !== "" && part !== ".") parts.push(part);
  }
  return parts.join("/");
}

/** `cat-file --batch`: a `<oid> <type> <size>` line, that many bytes, then a newline. */
function parseBatch(output: Buffer): ReadonlyMap<string, Buffer> {
  const blobs = new Map<string, Buffer>();
  for (let at = 0; at < output.length;) {
    const end = output.indexOf(0x0a, at);
    if (end === -1) break;
    const [oid = "", type, size] = output.toString("utf8", at, end).split(" ");
    at = end + 1;
    if (type !== "blob") continue;
    const length = Number(size);
    blobs.set(oid, output.subarray(at, at + length));
    at += length + 1;
  }
  return blobs;
}

export const makeSkillSource = Effect.fn("makeSkillSource")(function* (yaml: Yaml) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const vcs = yield* VcsProcess.VcsProcess;
  const github = yield* GitHubUrl;

  const unreadable = (repository: string) => (cause: unknown) =>
    new AgentLibraryError({
      reason: "source",
      message: `Could not read ${repository} from GitHub. Check that it exists and that this machine can reach it.`,
      cause,
    });

  /** An empty repository in a folder that goes away with the scope, and git bound to it. */
  const openRepository = Effect.fn("SkillSource.openRepository")(function* (repository: string) {
    const invalid = sourceProblem({ repository, path: "" });
    if (invalid !== undefined) {
      return yield* new AgentLibraryError({ reason: "invalid", message: invalid });
    }
    const cwd = yield* fs
      .makeTempDirectoryScoped({ prefix: "t3-skill-source-" })
      .pipe(Effect.mapError(unreadable(repository)));
    const git = (
      args: ReadonlyArray<string>,
      options: {
        readonly stdin?: string;
        readonly onStdoutChunk?: (chunk: Uint8Array) => void;
      } = {},
    ) =>
      vcs
        .run({
          operation: "AgentLibrary.source",
          command: "git",
          args: [
            "-c",
            `core.hooksPath=${path.join(cwd, "no-hooks")}`,
            "-c",
            "fetch.negotiationAlgorithm=noop",
            "-c",
            "submodule.recurse=false",
            ...args,
          ],
          cwd,
          env: GIT_ENV,
          timeoutMs: FETCH_TIMEOUT_MS,
          ...(options.onStdoutChunk === undefined
            ? { maxOutputBytes: MAX_TREE_BYTES, outputMode: "error" as const }
            : { maxOutputBytes: 1, outputMode: "truncate" as const }),
          ...options,
        })
        .pipe(
          Effect.map((output) => output.stdout),
          Effect.mapError(unreadable(repository)),
        );
    yield* git(["init", "--quiet", "--template="]);
    yield* git(["remote", "add", "origin", `${github}/${repository}.git`]);
    return git;
  });

  const openSnapshot = Effect.fn("SkillSource.openSnapshot")(function* (
    source: LibrarySkillSource,
  ) {
    const invalid = sourceProblem(source);
    if (invalid !== undefined) {
      return yield* new AgentLibraryError({ reason: "invalid", message: invalid });
    }
    const git = yield* openRepository(source.repository);
    yield* git([
      "fetch",
      "--quiet",
      "--depth=1",
      "--filter=blob:none",
      "--no-tags",
      "--no-recurse-submodules",
      "origin",
      source.commit ?? source.ref ?? "HEAD",
    ]);
    const commit = (yield* git(["rev-parse", "--verify", "FETCH_HEAD^{commit}"])).trim();
    if (source.commit !== undefined && commit !== source.commit) {
      return yield* new AgentLibraryError({
        reason: "source",
        message: `GitHub returned another commit of ${source.repository} than the one asked for.`,
      });
    }
    const root = (yield* git(["rev-parse", "--verify", `${commit}^{tree}`])).trim();
    const folders = new Map([["", root]]);
    const files: Array<TreeEntry> = [];
    for (const line of (yield* git(["ls-tree", "-r", "-t", "-z", commit])).split("\0")) {
      const match = /^(\d+) (\w+) ([0-9a-f]+)\t([\s\S]+)$/.exec(line);
      if (match === null) continue;
      const [, mode = "", type, oid = "", file = ""] = match;
      if (type === "tree") folders.set(file, oid);
      else files.push({ mode, oid, path: file });
    }
    const fetched = new Set<string>();
    // One request for all of them: git would otherwise fetch each missing file on its own.
    const fetchBlobs = Effect.fn("SkillSource.fetchBlobs")(function* (oids: ReadonlyArray<string>) {
      const missing = [...new Set(oids)].filter((oid) => !fetched.has(oid));
      if (missing.length === 0) return;
      yield* git(
        [
          "fetch",
          "--quiet",
          "--no-tags",
          "--no-write-fetch-head",
          "--no-recurse-submodules",
          "--filter=blob:none",
          "--stdin",
          "origin",
        ],
        { stdin: `${missing.join("\n")}\n` },
      );
      for (const oid of missing) fetched.add(oid);
    });
    return {
      commit,
      folders,
      files,
      sizes: Effect.fn("SkillSource.sizes")(function* (oids) {
        yield* fetchBlobs(oids);
        const output = yield* git(["cat-file", "--batch-check"], { stdin: `${oids.join("\n")}\n` });
        return new Map(
          output.split("\n").flatMap((line) => {
            const [oid, type, size] = line.split(" ");
            return oid !== undefined && type === "blob" ? [[oid, Number(size)] as const] : [];
          }),
        );
      }),
      contents: Effect.fn("SkillSource.contents")(function* (oids) {
        yield* fetchBlobs(oids);
        const chunks: Array<Uint8Array> = [];
        yield* git(["cat-file", "--batch"], {
          stdin: `${oids.join("\n")}\n`,
          onStdoutChunk: (chunk) => {
            chunks.push(chunk);
          },
        });
        return parseBatch(Buffer.concat(chunks));
      }),
    } satisfies Snapshot;
  });

  /** `owner/repo`, or a GitHub URL whose `/tree/<ref>/<folder>` may name a ref with slashes. */
  const parseSource = Effect.fn("SkillSource.parseSource")(function* (text: string) {
    const match =
      /^(?:(?:https?:\/\/)?(?:www\.)?github\.com\/|git@github\.com:)?([^/\s?#]+\/[^/\s?#]+?)(?:\.git)?(?:\/(?:tree|blob)\/([^?#]+?))?\/?(?:[?#].*)?$/.exec(
        text,
      );
    const repository = match?.[1] ?? "";
    if (!REPOSITORY.test(repository)) {
      return yield* new AgentLibraryError({
        reason: "invalid",
        message: "Enter owner/repo or a GitHub link to a repository or folder.",
      });
    }
    const rest = yield* Effect.try({
      try: () => decodeURIComponent(match?.[2] ?? ""),
      catch: () =>
        new AgentLibraryError({ reason: "invalid", message: "The GitHub link is not valid." }),
    });
    if (rest === "") return { repository, path: "" };
    const segments = rest.replace(/\/?SKILL\.md$/, "").split("/");
    let refLength = 1;
    if (segments.length > 1) {
      const git = yield* openRepository(repository);
      const refs = new Set(
        (yield* git(["ls-remote", "--heads", "--tags", "origin"]))
          .split("\n")
          .map((line) => line.replace(/^\S+\s+refs\/(?:heads|tags)\//, "")),
      );
      for (let length = segments.length; length > 1; length -= 1) {
        if (!refs.has(segments.slice(0, length).join("/"))) continue;
        refLength = length;
        break;
      }
    }
    return {
      repository,
      ref: segments.slice(0, refLength).join("/"),
      path: segments.slice(refLength).join("/"),
    };
  });

  const inspect = Effect.fn("SkillSource.inspect")(function* (input: LibraryInspectSourceInput) {
    const asked: LibrarySkillSource = yield* parseSource(input.source);
    const snapshot = yield* openSnapshot(asked);
    const folders = snapshot.files
      .filter((file) => /(?:^|\/)SKILL\.md$/.test(file.path) && file.mode.startsWith("100"))
      .map((file) => file.path.replace(/\/?SKILL\.md$/, ""))
      .filter((folder) => folder === asked.path || inFolder(asked.path)({ path: folder }))
      .filter((folder) => !folder.split("/").includes("node_modules"))
      .sort((a, b) => a.split("/").length - b.split("/").length || (a < b ? -1 : 1));
    const candidates = folders
      // A SKILL.md inside another skill is that skill's material.
      .filter((folder) => !folders.some((other) => other !== "" && folder.startsWith(`${other}/`)))
      .map((folder) => ({ folder, files: filesIn(snapshot, folder) }))
      .filter(({ files }) => files.length <= MAX_SKILL_FILES);
    const sizes = yield* snapshot.sizes(
      candidates.flatMap(({ files }) =>
        files.filter((file) => file.mode !== "160000").map((file) => file.oid),
      ),
    );
    const manifestOf = (candidate: (typeof candidates)[number]) =>
      candidate.files.find((file) => relativeTo(candidate.folder, file.path) === "SKILL.md")?.oid ??
      "";
    const small = candidates.filter(
      ({ files }) =>
        files.reduce((total, file) => total + (sizes.get(file.oid) ?? 0), 0) <= MAX_SKILL_BYTES,
    );
    const manifests = yield* snapshot.contents(small.map(manifestOf));
    const skills = new Map<string, LibrarySourceSkill>();
    for (const candidate of small) {
      const fields = parseFrontmatter(
        yaml,
        manifests.get(manifestOf(candidate))?.toString("utf8") ?? "",
      )?.fields;
      const { name: named, description } = (fields ?? {}) as Record<string, unknown>;
      const fallback = candidate.folder.split("/").at(-1) || asked.repository.split("/")[1] || "";
      const name = (typeof named === "string" && named.trim() ? named : fallback)
        .trim()
        .toLowerCase()
        .replace(/[\s.]+/g, "-");
      const treeHash = snapshot.folders.get(candidate.folder);
      // Repositories often hold one skill in several harnesses' folders; the shallowest one wins.
      if (!isItemName(name) || skills.has(name) || treeHash === undefined) continue;
      skills.set(name, {
        name,
        description: typeof description === "string" ? description.trim() : "",
        source: { ...asked, path: candidate.folder, commit: snapshot.commit, treeHash },
        files: candidate.files.map((file) => ({
          path: relativeTo(candidate.folder, file.path),
          size: sizes.get(file.oid) ?? 0,
        })),
      });
    }
    if (skills.size === 0) {
      return yield* new AgentLibraryError({
        reason: "source",
        message: `No skill T3 Code can install was found in ${asked.repository}.`,
      });
    }
    return { skills: [...skills.values()].sort((a, b) => (a.name < b.name ? -1 : 1)) };
  }, Effect.scoped);

  /** One skill's files at exactly `source.commit`. */
  const download = Effect.fn("SkillSource.download")(function* (source: LibrarySkillSource) {
    const refuse = (message: string) => new AgentLibraryError({ reason: "source", message });
    if (source.commit === undefined) {
      return yield* new AgentLibraryError({
        reason: "invalid",
        message: "Look at the repository first, so the skill installs from the commit you saw.",
      });
    }
    const snapshot = yield* openSnapshot(source);
    const treeHash = snapshot.folders.get(source.path);
    if (treeHash === undefined || (source.treeHash !== undefined && source.treeHash !== treeHash)) {
      return yield* refuse("The skill's folder is not what was inspected. Look at it again.");
    }
    const entries = filesIn(snapshot, source.path);
    if (entries.length > MAX_SKILL_FILES) return yield* refuse(TOO_LARGE);
    if (entries.some((entry) => entry.mode === "160000")) {
      return yield* refuse("The skill contains a Git submodule, which T3 Code does not install.");
    }
    const sizes = yield* snapshot.sizes(entries.map((entry) => entry.oid));
    if ([...sizes.values()].reduce((total, size) => total + size, 0) > MAX_SKILL_BYTES) {
      return yield* refuse(TOO_LARGE);
    }
    const contents = yield* snapshot.contents(entries.map((entry) => entry.oid));
    const files: Array<LibrarySkillFile> = [];
    for (const entry of entries) {
      let origin: TreeEntry | undefined = entry;
      if (entry.mode === "120000") {
        const target = linkTarget(entry.path, contents.get(entry.oid)?.toString("utf8") ?? "");
        origin = entries.find((other) => other.path === target && other.mode.startsWith("100"));
      }
      const content = origin && contents.get(origin.oid);
      if (origin === undefined || content === undefined) {
        return yield* refuse(
          `The skill's ${entry.path} links to something T3 Code cannot install.`,
        );
      }
      files.push({
        path: relativeTo(source.path, entry.path),
        contentBase64: content.toString("base64"),
        ...(origin.mode === "100755" ? { executable: true } : {}),
      });
    }
    const checked = normalizeSkillFiles(files);
    if ("problem" in checked) return yield* refuse(checked.problem);
    return { files: checked.files, source: { ...source, treeHash } };
  }, Effect.scoped);

  /** The branch's newest commit and the tree SHA of each folder in it. */
  const latest = Effect.fn("SkillSource.latest")(function* (repository: string, ref?: string) {
    const { commit, folders } = yield* openSnapshot({
      repository,
      path: "",
      ...(ref === undefined ? {} : { ref }),
    });
    return { commit, folders };
  }, Effect.scoped);

  return { inspect, download, latest };
});
