import * as Schema from "effect/Schema";

import { EnvironmentId, TrimmedNonEmptyString } from "./baseSchemas.ts";

/** The harnesses whose own folders T3 Code writes agents and skills to. */
export const LibraryHarness = Schema.Literals(["claude", "codex", "antigravity"]);
export type LibraryHarness = typeof LibraryHarness.Type;

export const LibraryItemKind = Schema.Literals(["agent", "skill"]);
export type LibraryItemKind = typeof LibraryItemKind.Type;

/** Names become file names on every platform, so they stay lowercase and separator-free. */
export const LibraryItemName = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,63}$/));
export type LibraryItemName = typeof LibraryItemName.Type;

/** Which machines an item belongs on. `selected` lists every one, the origin included. */
export const LibrarySyncScope = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("machine") }),
  Schema.Struct({ kind: Schema.Literal("all") }),
  Schema.Struct({
    kind: Schema.Literal("selected"),
    environmentIds: Schema.Array(EnvironmentId),
  }),
]);
export type LibrarySyncScope = typeof LibrarySyncScope.Type;

/**
 * What this machine was last told about a synced item. An item without one was made outside
 * T3 Code and is never synced. `digest` differs from the item's own once its files are hand-edited.
 */
export const LibrarySyncRecord = Schema.Struct({
  scope: LibrarySyncScope,
  /** ISO time of the edit, carried unchanged between machines: the newest one wins. */
  updatedAt: Schema.String,
  digest: Schema.String,
});
export type LibrarySyncRecord = typeof LibrarySyncRecord.Type;

/** A synced item that was removed, kept so a machine that was away removes it too. */
export const LibraryTombstone = Schema.Struct({
  kind: LibraryItemKind,
  name: LibraryItemName,
  scope: LibrarySyncScope,
  updatedAt: Schema.String,
});
export type LibraryTombstone = typeof LibraryTombstone.Type;

const JsonFields = Schema.Record(Schema.String, Schema.Json);

/** `extra` holds the file's fields T3 Code does not model, so saving never drops them. */
export const ClaudeAgentOptions = Schema.Struct({
  model: Schema.optionalKey(Schema.String),
  effort: Schema.optionalKey(Schema.String),
  tools: Schema.optionalKey(Schema.Array(Schema.String)),
  disallowedTools: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Claude Code's own shape: server names, or `{ name: config }` entries only this agent sees. */
  mcpServers: Schema.optionalKey(Schema.Array(Schema.Json)),
  permissionMode: Schema.optionalKey(Schema.String),
  maxTurns: Schema.optionalKey(Schema.Int),
  memory: Schema.optionalKey(Schema.String),
  color: Schema.optionalKey(Schema.String),
  background: Schema.optionalKey(Schema.Boolean),
  isolation: Schema.optionalKey(Schema.String),
  extra: Schema.optionalKey(JsonFields),
});
export type ClaudeAgentOptions = typeof ClaudeAgentOptions.Type;

export const CodexAgentOptions = Schema.Struct({
  model: Schema.optionalKey(Schema.String),
  effort: Schema.optionalKey(Schema.String),
  extra: Schema.optionalKey(JsonFields),
});
export type CodexAgentOptions = typeof CodexAgentOptions.Type;

export const AntigravityAgentOptions = Schema.Struct({
  model: Schema.optionalKey(Schema.String),
  tools: Schema.optionalKey(Schema.Array(Schema.String)),
  commandExecutionPolicy: Schema.optionalKey(Schema.String),
  extra: Schema.optionalKey(JsonFields),
});
export type AntigravityAgentOptions = typeof AntigravityAgentOptions.Type;

/** One agent on every harness it is written for: a present key means that harness has it. */
export const LibraryAgent = Schema.Struct({
  name: LibraryItemName,
  description: TrimmedNonEmptyString,
  prompt: Schema.String,
  /** Library skills it reads first. Written into its files as this machine's absolute paths. */
  skills: Schema.Array(LibraryItemName),
  claude: Schema.optionalKey(ClaudeAgentOptions),
  codex: Schema.optionalKey(CodexAgentOptions),
  antigravity: Schema.optionalKey(AntigravityAgentOptions),
});
export type LibraryAgent = typeof LibraryAgent.Type;

/** Where a skill was installed from, as `npx skills` records it. */
export const LibrarySkillSource = Schema.Struct({
  /** `owner/repo`. */
  repository: Schema.String,
  /** The skill's folder in the repository; empty for the root. */
  path: Schema.String,
  ref: Schema.optionalKey(Schema.String),
  commit: Schema.optionalKey(Schema.String),
  /** Git tree SHA of the installed folder: an update exists when the repository's differs. */
  treeHash: Schema.optionalKey(Schema.String),
});
export type LibrarySkillSource = typeof LibrarySkillSource.Type;

export const LibrarySkillFile = Schema.Struct({
  /** Relative to the skill's folder, with `/` separators. */
  path: Schema.String,
  contentBase64: Schema.String,
  executable: Schema.optionalKey(Schema.Boolean),
});
export type LibrarySkillFile = typeof LibrarySkillFile.Type;

export const LibrarySkill = Schema.Struct({
  name: LibraryItemName,
  files: Schema.Array(LibrarySkillFile),
  /** Harnesses whose normal sessions see it. Empty: only agents that name it can use it. */
  harnesses: Schema.Array(LibraryHarness),
  source: Schema.optionalKey(LibrarySkillSource),
});
export type LibrarySkill = typeof LibrarySkill.Type;

export const LibraryItem = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("agent"), agent: LibraryAgent }),
  Schema.Struct({ kind: Schema.Literal("skill"), skill: LibrarySkill }),
]);
export type LibraryItem = typeof LibraryItem.Type;

const LibraryEntryFields = {
  /** The name on disk, which may not be a valid `LibraryItemName` for a hand-made item. */
  name: Schema.String,
  description: Schema.String,
  /** Hash of the portable item, equal on every machine that has the same one. */
  digest: Schema.String,
  sync: Schema.optionalKey(LibrarySyncRecord),
  harnesses: Schema.Array(LibraryHarness),
  /** Why T3 Code shows the item but will not write it, such as files that disagree. */
  problem: Schema.optionalKey(Schema.String),
};

export const LibraryAgentEntry = Schema.Struct({
  ...LibraryEntryFields,
  skills: Schema.Array(Schema.String),
});
export type LibraryAgentEntry = typeof LibraryAgentEntry.Type;

export const LibrarySkillEntry = Schema.Struct({
  ...LibraryEntryFields,
  source: Schema.optionalKey(LibrarySkillSource),
  /** Agents on this machine that name it. */
  usedBy: Schema.Array(Schema.String),
  /** Its separate folders on this machine, when there are several. They differ if `problem` is set. */
  copies: Schema.optionalKey(
    Schema.Array(Schema.Struct({ folder: Schema.String, digest: Schema.String })),
  ),
});
export type LibrarySkillEntry = typeof LibrarySkillEntry.Type;

export const LibraryListResult = Schema.Struct({
  agents: Schema.Array(LibraryAgentEntry),
  skills: Schema.Array(LibrarySkillEntry),
  tombstones: Schema.Array(LibraryTombstone),
});
export type LibraryListResult = typeof LibraryListResult.Type;

export const LibraryGetInput = Schema.Struct({
  kind: LibraryItemKind,
  name: Schema.String,
  /** The `folder` of one of a skill's separate copies. Saving that item replaces them all. */
  copy: Schema.optionalKey(Schema.String),
});
export type LibraryGetInput = typeof LibraryGetInput.Type;

export const LibraryGetResult = Schema.Struct({ item: LibraryItem, digest: Schema.String });
export type LibraryGetResult = typeof LibraryGetResult.Type;

export const LibraryPutInput = Schema.Struct({
  item: LibraryItem,
  scope: LibrarySyncScope,
  /** Set when copying an edit made elsewhere. Absent for a new edit: the server stamps it. */
  updatedAt: Schema.optionalKey(Schema.String),
  /** The digest the edit was based on, or null for a new item. A mismatch is refused. */
  expectedDigest: Schema.NullOr(Schema.String),
});
export type LibraryPutInput = typeof LibraryPutInput.Type;

export const LibraryPutResult = Schema.Struct({ digest: Schema.String, sync: LibrarySyncRecord });
export type LibraryPutResult = typeof LibraryPutResult.Type;

export const LibraryRemoveInput = Schema.Struct({
  kind: LibraryItemKind,
  name: Schema.String,
  expectedDigest: Schema.String,
  /** Set when copying a removal made elsewhere. */
  tombstone: Schema.optionalKey(LibraryTombstone),
});
export type LibraryRemoveInput = typeof LibraryRemoveInput.Type;

export const LibraryInspectSourceInput = Schema.Struct({
  /** `owner/repo`, a GitHub URL, or a GitHub folder URL. */
  source: TrimmedNonEmptyString,
});
export type LibraryInspectSourceInput = typeof LibraryInspectSourceInput.Type;

export const LibrarySourceSkill = Schema.Struct({
  name: LibraryItemName,
  description: Schema.String,
  source: LibrarySkillSource,
  files: Schema.Array(Schema.Struct({ path: Schema.String, size: Schema.Int })),
});
export type LibrarySourceSkill = typeof LibrarySourceSkill.Type;

export const LibraryInspectSourceResult = Schema.Struct({
  skills: Schema.Array(LibrarySourceSkill),
});
export type LibraryInspectSourceResult = typeof LibraryInspectSourceResult.Type;

/** Installs or updates one skill at the commit that was inspected. Runs nothing from it. */
export const LibraryInstallSkillInput = Schema.Struct({
  name: LibraryItemName,
  source: LibrarySkillSource,
  harnesses: Schema.Array(LibraryHarness),
  scope: LibrarySyncScope,
  expectedDigest: Schema.NullOr(Schema.String),
});
export type LibraryInstallSkillInput = typeof LibraryInstallSkillInput.Type;

export const LibraryCheckUpdatesResult = Schema.Struct({
  updates: Schema.Array(Schema.Struct({ name: Schema.String, source: LibrarySkillSource })),
  /** Repositories that could not be read, so their skills are unknown rather than current. */
  failures: Schema.Array(Schema.Struct({ repository: Schema.String, message: Schema.String })),
});
export type LibraryCheckUpdatesResult = typeof LibraryCheckUpdatesResult.Type;

export class AgentLibraryError extends Schema.TaggedError<AgentLibraryError>()(
  "AgentLibraryError",
  {
    reason: Schema.Literals(["not-found", "changed", "invalid", "read-only", "source", "io"]),
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}
