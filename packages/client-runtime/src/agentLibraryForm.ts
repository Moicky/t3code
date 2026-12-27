import {
  LibraryItemName,
  type AntigravityAgentOptions,
  type ClaudeAgentOptions,
  type CodexAgentOptions,
  type LibraryAgent,
  type LibraryItem,
  type LibrarySkill,
  type LibrarySkillFile,
} from "@t3tools/contracts/agentLibrary";
import * as Base64 from "effect/encoding/Base64";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

export const isLibraryItemName = Schema.is(LibraryItemName);

/** An agent as its form holds it: lists and JSON as text, an unset choice as "". */
export interface AgentDraft {
  readonly name: string;
  readonly description: string;
  readonly prompt: string;
  readonly skills: ReadonlyArray<string>;
  readonly claude: {
    readonly enabled: boolean;
    readonly model: string;
    readonly effort: string;
    readonly tools: string;
    readonly disallowedTools: string;
    readonly mcpServers: string;
    readonly permissionMode: string;
    readonly maxTurns: string;
    readonly memory: string;
    readonly color: string;
    readonly isolation: string;
    readonly background: boolean;
  };
  readonly codex: { readonly enabled: boolean; readonly model: string; readonly effort: string };
  readonly antigravity: {
    readonly enabled: boolean;
    readonly model: string;
    readonly tools: string;
    readonly commandExecutionPolicy: string;
  };
}

export type AgentDraftProblem =
  | "name"
  | "name-taken"
  | "description"
  | "harness"
  | "mcpServers"
  | "maxTurns";

export function agentDraft(agent: LibraryAgent | null): AgentDraft {
  const { claude, codex, antigravity } = agent ?? {};
  return {
    name: agent?.name ?? "",
    description: agent?.description ?? "",
    prompt: agent?.prompt ?? "",
    skills: agent?.skills ?? [],
    claude: {
      enabled: agent === null || claude !== undefined,
      model: claude?.model ?? "",
      effort: claude?.effort ?? "",
      tools: claude?.tools?.join(", ") ?? "",
      disallowedTools: claude?.disallowedTools?.join(", ") ?? "",
      mcpServers: claude?.mcpServers ? JSON.stringify(claude.mcpServers, null, 2) : "",
      permissionMode: claude?.permissionMode ?? "",
      maxTurns: claude?.maxTurns?.toString() ?? "",
      memory: claude?.memory ?? "",
      color: claude?.color ?? "",
      isolation: claude?.isolation ?? "",
      background: claude?.background === true,
    },
    codex: {
      enabled: codex !== undefined,
      model: codex?.model ?? "",
      effort: codex?.effort ?? "",
    },
    antigravity: {
      enabled: antigravity !== undefined,
      model: antigravity?.model ?? "",
      tools: antigravity?.tools?.join(", ") ?? "",
      commandExecutionPolicy: antigravity?.commandExecutionPolicy ?? "",
    },
  };
}

/** Commas inside parentheses belong to a rule, as in `Bash(git add:*, git commit:*)`. */
const splitTools = (text: string) =>
  text
    .split(/[,\n](?![^(]*\))/)
    .map((tool) => tool.trim())
    .filter(Boolean);

/** An empty list means "no tools", unlike a missing one, so clearing nothing keeps it. */
const toolsField = (text: string, saved: ReadonlyArray<string> | undefined) => {
  const tools = splitTools(text);
  return tools.length > 0 || saved?.length === 0 ? tools : undefined;
};

/** Null when the text is not a list of names and `{ name: config }` entries. */
function parseMcpServers(text: string): ClaudeAgentOptions["mcpServers"] | null {
  if (text.trim() === "") return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  const isObject = (entry: unknown) =>
    typeof entry === "object" && entry !== null && !Array.isArray(entry);
  if (!Array.isArray(value)) return null;
  return value.every((entry) => typeof entry === "string" || isObject(entry))
    ? (value as NonNullable<ClaudeAgentOptions["mcpServers"]>)
    : null;
}

export function agentDraftProblem(
  draft: AgentDraft,
  takenNames: ReadonlySet<string>,
): AgentDraftProblem | null {
  if (!isLibraryItemName(draft.name)) return "name";
  if (takenNames.has(draft.name)) return "name-taken";
  if (draft.description.trim() === "") return "description";
  const { claude, codex, antigravity } = draft;
  if (!claude.enabled && !codex.enabled && !antigravity.enabled) return "harness";
  if (claude.enabled && parseMcpServers(claude.mcpServers) === null) return "mcpServers";
  if (claude.enabled && !/^(?:|[1-9]\d{0,8})$/.test(claude.maxTurns.trim())) return "maxTurns";
  return null;
}

type Present<T> = { [Key in keyof T]: Exclude<T[Key], undefined> };

/** Leaves out unset fields, which the files then don't mention. */
const present = <T extends object>(fields: T) =>
  Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined && value !== ""),
  ) as Partial<Present<T>>;

/** The agent a valid draft describes. `saved` keeps what the form has no field for. */
export function agentFromDraft(draft: AgentDraft, saved: LibraryAgent | null): LibraryAgent {
  const { claude, codex, antigravity } = draft;
  const maxTurns = claude.maxTurns.trim();
  return {
    name: draft.name,
    description: draft.description.trim(),
    prompt: draft.prompt,
    skills: draft.skills,
    ...(claude.enabled
      ? {
          claude: present({
            model: claude.model.trim(),
            effort: claude.effort,
            tools: toolsField(claude.tools, saved?.claude?.tools),
            disallowedTools: toolsField(claude.disallowedTools, saved?.claude?.disallowedTools),
            mcpServers: parseMcpServers(claude.mcpServers) ?? undefined,
            permissionMode: claude.permissionMode,
            maxTurns: maxTurns === "" ? undefined : Number(maxTurns),
            memory: claude.memory,
            color: claude.color,
            isolation: claude.isolation,
            background:
              claude.background || (saved?.claude?.background === false ? false : undefined),
            extra: saved?.claude?.extra,
          }) satisfies ClaudeAgentOptions,
        }
      : {}),
    ...(codex.enabled
      ? {
          codex: present({
            model: codex.model.trim(),
            effort: codex.effort,
            extra: saved?.codex?.extra,
          }) satisfies CodexAgentOptions,
        }
      : {}),
    ...(antigravity.enabled
      ? {
          antigravity: present({
            model: antigravity.model.trim(),
            tools: toolsField(antigravity.tools, saved?.antigravity?.tools),
            commandExecutionPolicy: antigravity.commandExecutionPolicy,
            extra: saved?.antigravity?.extra,
          }) satisfies AntigravityAgentOptions,
        }
      : {}),
  };
}

const SKILL_FILE = "SKILL.md";

/** The text of a skill's SKILL.md, or "" when it has none or it is not text. */
export function skillText(files: ReadonlyArray<LibrarySkillFile>): string {
  const file = files.find(({ path }) => path === SKILL_FILE);
  return file === undefined
    ? ""
    : Result.getOrElse(Base64.decodeString(file.contentBase64), () => "");
}

export const otherSkillFiles = (files: ReadonlyArray<LibrarySkillFile>) =>
  files.filter(({ path }) => path !== SKILL_FILE);

export function withSkillText(
  files: ReadonlyArray<LibrarySkillFile>,
  text: string,
): LibrarySkill["files"] {
  const file = files.find(({ path }) => path === SKILL_FILE);
  return [
    { ...file, path: SKILL_FILE, contentBase64: Base64.encode(text) },
    ...otherSkillFiles(files),
  ];
}

/** The name and whether there is a description, from the header SKILL.md starts with. */
export function skillHeader(text: string): { name: string; hasDescription: boolean } {
  const header = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text)?.[1] ?? "";
  const name = /^name:[ \t]*(.*?)[ \t]*$/m.exec(header)?.[1] ?? "";
  return {
    name: name.replace(/^(["'])(.*)\1$/, "$2"),
    hasDescription: /^description:[ \t]*(?:\S|\r?\n[ \t]+\S)/m.test(header),
  };
}

/** Everything a person compares between two versions of an item, as one text. */
export function libraryItemText(item: LibraryItem): string {
  if (item.kind === "agent") {
    const { name: _name, prompt, ...fields } = item.agent;
    return `${JSON.stringify(fields, null, 2)}\n\n${prompt}`;
  }
  const { files, harnesses } = item.skill;
  const others = otherSkillFiles(files).map(
    ({ path, contentBase64 }) => `${path} (${base64ByteLength(contentBase64)} B)`,
  );
  return `${JSON.stringify({ harnesses, files: others }, null, 2)}\n\n${skillText(files)}`;
}

export const base64ByteLength = (base64: string) =>
  Math.floor((base64.replace(/=+$/, "").length * 3) / 4);
