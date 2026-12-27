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
import { fromYaml } from "@t3tools/shared/schemaYaml";
import * as Base64 from "effect/encoding/Base64";
import * as Hash from "effect/Hash";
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
      tools: toolsText(claude?.tools),
      disallowedTools: toolsText(claude?.disallowedTools),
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
      tools: toolsText(antigravity?.tools),
      commandExecutionPolicy: antigravity?.commandExecutionPolicy ?? "",
    },
  };
}

/** Commas inside parentheses belong to a rule, as in `Bash(git add:*, git commit:*)`. */
function splitTools(text: string) {
  const tools = [""];
  let depth = 0;
  for (const character of text) {
    if (depth === 0 && (character === "," || character === "\n")) {
      tools.push("");
      continue;
    }
    if (character === "(") depth += 1;
    else if (character === ")") depth = Math.max(0, depth - 1);
    tools[tools.length - 1] += character;
  }
  return tools.map((tool) => tool.trim()).filter(Boolean);
}

const toolsText = (tools: ReadonlyArray<string> | undefined) => tools?.join(", ") ?? "";

/** An empty list means "no tools", unlike a missing one, so clearing nothing keeps it. */
const toolsField = (text: string, saved: ReadonlyArray<string> | undefined) => {
  if (saved !== undefined && text === toolsText(saved)) return saved;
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

/** A file's text, or null when it is not UTF-8 text. */
function fileText({ contentBase64 }: LibrarySkillFile): string | null {
  const bytes = Result.getOrNull(Base64.decode(contentBase64));
  if (bytes === null || bytes.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** The text of a skill's SKILL.md, "" when it has none, or null when it is not UTF-8 text. */
export function skillText(files: ReadonlyArray<LibrarySkillFile>): string | null {
  const file = files.find(({ path }) => path === SKILL_FILE);
  return file === undefined ? "" : fileText(file);
}

export const otherSkillFiles = (files: ReadonlyArray<LibrarySkillFile>) =>
  files.filter(({ path }) => path !== SKILL_FILE);

/** Keeps the file's Windows line endings, which a text field drops. */
export function withSkillText(
  files: ReadonlyArray<LibrarySkillFile>,
  text: string,
): LibrarySkill["files"] {
  const file = files.find(({ path }) => path === SKILL_FILE);
  const ending = file && fileText(file)?.includes("\r\n") ? "\r\n" : "\n";
  const content = text.replace(/\r?\n/g, ending);
  return [
    { ...file, path: SKILL_FILE, contentBase64: Base64.encode(content) },
    ...otherSkillFiles(files),
  ];
}

const decodeHeader = Schema.decodeUnknownResult(
  fromYaml(Schema.Record(Schema.String, Schema.Unknown)),
);

/** The name and whether there is a description, from the header SKILL.md starts with. */
export function skillHeader(text: string): { name: string; hasDescription: boolean } {
  const header = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text)?.[1] ?? "";
  const fields = Result.getOrNull(decodeHeader(header));
  if (fields !== null) {
    const { name, description } = fields;
    return {
      name: typeof name === "string" ? name : "",
      hasDescription: typeof description === "string" && description.trim() !== "",
    };
  }
  // Harnesses also read headers that are not valid YAML, such as a description with a colon.
  const name = /^name:[ \t]*(.*?)[ \t]*$/m.exec(header)?.[1] ?? "";
  return {
    name: name.replace(/^(["'])(.*)\1$/, "$2"),
    hasDescription: /^description:[ \t]*(?:\S|\r?\n[ \t]+\S)/m.test(header),
  };
}

/**
 * Everything a person compares between two versions of an item, as one text. A file that is not
 * text shows a hash of its contents, so two of the same size still look different.
 */
export function libraryItemText(item: LibraryItem): string {
  if (item.kind === "agent") {
    const { name: _name, prompt, ...fields } = item.agent;
    return `${JSON.stringify(fields, null, 2)}\n\n${prompt}`;
  }
  const { files, harnesses } = item.skill;
  return [
    JSON.stringify({ harnesses }, null, 2),
    ...files.map((file) => {
      const { path, contentBase64 } = file;
      const text = fileText(file);
      return `── ${path} ──\n${text ?? `${base64ByteLength(contentBase64)} B, ${contentHash(contentBase64)}`}`;
    }),
  ].join("\n\n");
}

const contentHash = (content: string) => (Hash.string(content) >>> 0).toString(16).padStart(8, "0");

export const base64ByteLength = (base64: string) =>
  Math.floor((base64.replace(/=+$/, "").length * 3) / 4);
