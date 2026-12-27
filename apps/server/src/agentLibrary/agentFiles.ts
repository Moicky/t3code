/** The three agent file formats, as text in and text out. Nothing here touches the disk. */
import type { LibraryAgent, LibraryHarness } from "@t3tools/contracts/agentLibrary";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";

import {
  quoteColonPlainScalars,
  quoteSpecialValues,
} from "../provider/Drivers/skillFrontmatter.ts";

export type Yaml = Pick<typeof import("yaml"), "parse" | "stringify">;
type Fields = Record<string, Schema.Json>;

/** What one agent file says, before it is matched with the agent's other files. */
export interface AgentFile {
  readonly name: string;
  readonly description: string;
  readonly prompt: string;
  /** The `SKILL.md` files its prompt tells it to read. */
  readonly skillPaths: ReadonlyArray<string>;
  /** The harness's own part of `LibraryAgent`. */
  readonly options: Fields;
  readonly problem?: string;
}

type FieldKind = "text" | "list" | "integer" | "flag" | "servers";
/** The file's key for each option the contract models, with the shape it takes. */
const FIELDS: Record<LibraryHarness, Record<string, readonly [key: string, kind: FieldKind]>> = {
  claude: {
    model: ["model", "text"],
    effort: ["effort", "text"],
    tools: ["tools", "list"],
    disallowedTools: ["disallowedTools", "list"],
    mcpServers: ["mcpServers", "servers"],
    permissionMode: ["permissionMode", "text"],
    maxTurns: ["maxTurns", "integer"],
    memory: ["memory", "text"],
    color: ["color", "text"],
    background: ["background", "flag"],
    isolation: ["isolation", "text"],
  },
  codex: { model: ["model", "text"], effort: ["model_reasoning_effort", "text"] },
  antigravity: {
    model: ["model", "text"],
    tools: ["tools", "list"],
    commandExecutionPolicy: ["commandExecutionPolicy", "text"],
  },
};

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const BLOCK_START = "<!-- t3:skills start -->";
const BLOCK_END = "<!-- t3:skills end -->";
const SKILL_BLOCK = new RegExp(`^${BLOCK_START}\\n([\\s\\S]*?)\\n${BLOCK_END}\\s*`);

const decodeFields = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json));
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const cleanText = (text: string) => text.replace(/\r\n?/g, "\n").trim();

/** Reads a Markdown file's frontmatter as Claude does, unquoted colons included. */
export function parseFrontmatter(
  yaml: Yaml,
  text: string,
): { readonly fields?: unknown; readonly body: string } | undefined {
  const contents = text.replace(/^\uFEFF/, "");
  const match = FRONTMATTER.exec(contents);
  if (match === null) return undefined;
  const source = match[1] ?? "";
  const body = contents.slice(match[0].length);
  const repaired = quoteColonPlainScalars(source);
  for (const candidate of [source, repaired, quoteSpecialValues(repaired)]) {
    try {
      return { fields: yaml.parse(candidate, { logLevel: "error" }) ?? {}, body };
    } catch {
      continue;
    }
  }
  return { body };
}

/** Splits `Read, Bash(git log:*, git show)` at the commas outside parentheses. */
const splitList = (text: string) =>
  (text.match(/(?:[^,(]|\([^)]*\)?)+/g) ?? []).map((item) => item.trim()).filter(Boolean);

function readField(kind: FieldKind, value: Schema.Json): Schema.Json | undefined {
  switch (kind) {
    case "text":
      return typeof value === "object" ? undefined : String(value);
    case "list":
      if (typeof value === "string") return splitList(value);
      return Array.isArray(value) && value.every((item) => typeof item === "string")
        ? value
        : undefined;
    case "integer": {
      const number = typeof value === "string" ? Number(value) : value;
      return Number.isInteger(number) ? number : undefined;
    }
    case "flag":
      if (value === "true" || value === "false") return value === "true";
      return typeof value === "boolean" ? value : undefined;
    case "servers":
      if (typeof value === "string") return splitList(value);
      if (Array.isArray(value)) return value;
      return isRecord(value)
        ? Object.entries(value).map(([name, config]) => ({ [name]: config }) as Schema.Json)
        : undefined;
  }
}

/** Undefined for a file the harness would not load as an agent, such as a README. */
export function parseAgentFile(
  harness: LibraryHarness,
  text: string,
  fallbackName: string,
  yaml: Yaml,
): AgentFile | undefined {
  const unreadable = (problem: string): AgentFile => ({
    name: fallbackName,
    description: "",
    prompt: "",
    skillPaths: [],
    options: {},
    problem,
  });
  let raw: unknown;
  let body: unknown;
  if (harness === "codex") {
    try {
      const file: Record<string, unknown> = parseToml(text);
      body = file.developer_instructions ?? "";
      raw = file;
    } catch {
      return unreadable("Its file is not valid TOML.");
    }
  } else {
    const parsed = parseFrontmatter(yaml, text);
    if (parsed === undefined) return undefined;
    raw = parsed.fields;
    body = parsed.body;
  }
  if (!isRecord(raw)) return unreadable("The settings at the top of its file could not be read.");
  const decoded = decodeFields(raw);
  if (Option.isNone(decoded) || typeof body !== "string") {
    return unreadable("Its file holds a value T3 Code cannot keep.");
  }
  const { name: rawName, description: rawDescription, ...rest } = decoded.value;
  // Claude Code skips a file without a name; the others fall back to the file's.
  if (rawName === undefined && harness === "claude") return undefined;
  const name = typeof rawName === "string" && rawName.trim() ? rawName.trim() : fallbackName;
  const description =
    typeof rawDescription === "string" || typeof rawDescription === "number"
      ? cleanText(String(rawDescription))
      : "";
  const extra: Fields = { ...rest };
  if (harness === "codex") delete extra.developer_instructions;
  const options: Fields = {};
  const mistyped: Array<string> = [];
  for (const [option, [key, kind]] of Object.entries(FIELDS[harness])) {
    const value = extra[key];
    delete extra[key];
    if (value === undefined || value === null) continue;
    const read = readField(kind, value);
    if (read === undefined) mistyped.push(key);
    else options[option] = read;
  }
  if (Object.keys(extra).length > 0) options.extra = extra;
  const prompt = cleanText(body);
  const block = SKILL_BLOCK.exec(prompt);
  const problem =
    mistyped.length > 0
      ? `Its file has a value T3 Code cannot read: ${mistyped.join(", ")}.`
      : description === ""
        ? "Its file has no description, so the harness does not load it."
        : undefined;
  return {
    name,
    description,
    prompt: block === null ? prompt : prompt.slice(block[0].length),
    skillPaths:
      block === null
        ? []
        : (block[1] ?? "")
            .split("\n")
            .flatMap((line) => (line.startsWith("- ") ? [line.slice(2).trim()] : [])),
    options,
    ...(problem === undefined ? {} : { problem }),
  };
}

/** A skill is its folder's name, on either platform's separator. */
export const skillNameOfPath = (file: string) => file.split(/[\\/]/).at(-2) ?? "";

export const promptWithSkills = (prompt: string, skillPaths: ReadonlyArray<string>) =>
  skillPaths.length === 0
    ? prompt
    : [
        BLOCK_START,
        "Before you start, read each of these files completely and follow them:",
        ...skillPaths.map((file) => `- ${file}`),
        BLOCK_END,
        "",
        prompt,
      ]
        .join("\n")
        .trimEnd();

export function renderAgentFile(harness: LibraryHarness, file: AgentFile, yaml: Yaml): string {
  const { extra, ...modeled } = file.options;
  const fields: Fields = { name: file.name, description: file.description };
  for (const [option, value] of Object.entries(modeled)) {
    const key = FIELDS[harness][option]?.[0];
    if (key !== undefined) fields[key] = value;
  }
  const all = { ...fields, ...(isRecord(extra) ? (extra as Fields) : {}) };
  const prompt = promptWithSkills(file.prompt, file.skillPaths);
  if (harness !== "codex") {
    return `---\n${yaml.stringify(all, { lineWidth: 0 })}---\n\n${prompt}\n`;
  }
  // stringify would put the whole prompt on one escaped line, which nobody can edit by hand.
  const literal = !prompt.includes("'''") && !/[\u0000-\u0008\u000B-\u001F\u007F]/.test(prompt);
  const { name, description, ...rest } = all;
  return [
    stringifyToml({ name, description }).trimEnd(),
    literal
      ? `developer_instructions = '''\n${prompt}\n'''`
      : stringifyToml({ developer_instructions: prompt }).trimEnd(),
    stringifyToml(rest),
  ]
    .join("\n")
    .trimEnd()
    .concat("\n");
}

/** The agent as its files will read back, so equal agents have equal digests. */
export function normalizeAgent(agent: LibraryAgent): LibraryAgent {
  const optionsOf = (harness: LibraryHarness) => {
    const given = agent[harness];
    if (given === undefined) return {};
    const { extra, ...modeled } = given;
    const taken = new Set([
      "name",
      "description",
      ...(harness === "codex" ? ["developer_instructions"] : []),
      ...Object.values(FIELDS[harness]).map(([key]) => key),
    ]);
    const kept = Object.entries(extra ?? {}).filter(
      // TOML has no null.
      ([key, value]) => !taken.has(key) && !(harness === "codex" && value === null),
    );
    return {
      [harness]: { ...modeled, ...(kept.length > 0 ? { extra: Object.fromEntries(kept) } : {}) },
    };
  };
  return {
    name: agent.name,
    description: cleanText(agent.description),
    prompt: cleanText(agent.prompt),
    skills: [...new Set(agent.skills)],
    ...optionsOf("claude"),
    ...optionsOf("codex"),
    ...optionsOf("antigravity"),
  };
}

export const startsWithSkillBlock = (prompt: string) => SKILL_BLOCK.test(prompt);
