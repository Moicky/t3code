/** The three agent file formats, as text in and text out. Nothing here touches the disk. */
import type { LibraryAgent, LibraryHarness } from "@t3tools/contracts/agentLibrary";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";

import {
  quoteColonPlainScalars,
  quoteSpecialValues,
} from "../provider/Drivers/skillFrontmatter.ts";

export type Yaml = Pick<typeof import("yaml"), "parse" | "parseDocument" | "stringify">;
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

/** Equal for equal JSON, whatever the order of its keys. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value !== "object" || value === null) return JSON.stringify(value) ?? "null";
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(",")}}`;
}

const cleanText = (text: string) => text.replace(/\r\n?/g, "\n").trim();

/** Reads a Markdown file's frontmatter as Claude does, unquoted colons included. */
export function parseFrontmatter(
  yaml: Yaml,
  text: string,
):
  | {
      readonly fields?: unknown;
      /** The YAML that parsed, repaired where Claude is more lenient than YAML. */
      readonly source?: string;
      readonly body: string;
    }
  | undefined {
  const contents = text.replace(/^\uFEFF/, "");
  const match = FRONTMATTER.exec(contents);
  if (match === null) return undefined;
  const source = match[1] ?? "";
  const body = contents.slice(match[0].length);
  const repaired = quoteColonPlainScalars(source);
  for (const candidate of [source, repaired, quoteSpecialValues(repaired)]) {
    try {
      return {
        fields: yaml.parse(candidate, { logLevel: "error" }) ?? {},
        source: candidate,
        body,
      };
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

/** The file's keys and values, without the prompt. */
function fieldsOf(harness: LibraryHarness, file: AgentFile): Fields {
  const { extra, ...modeled } = file.options;
  const fields: Fields = { name: file.name, description: file.description };
  for (const [option, value] of Object.entries(modeled)) {
    const key = FIELDS[harness][option]?.[0];
    if (key !== undefined) fields[key] = value;
  }
  return { ...fields, ...(isRecord(extra) ? (extra as Fields) : {}) };
}

/** Keys to set, and keys to drop as undefined, to turn one file's fields into the other's. */
const changedFields = (before: Fields, after: Fields) =>
  [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter(
      (key) =>
        canonicalJson(before[key]) !== canonicalJson(after[key]) || key in before !== key in after,
    )
    .map((key) => [key, after[key]] as const);

function tomlStatement(key: string, value: Schema.Json): string {
  // stringify would put the whole prompt on one escaped line, which nobody can edit by hand.
  const literal =
    key === "developer_instructions" &&
    typeof value === "string" &&
    !value.includes("'''") &&
    !/[\u0000-\u0008\u000B-\u001F\u007F]/.test(value);
  return literal ? `${key} = '''\n${value}\n'''` : stringifyToml({ [key]: value }).trimEnd();
}

/** The file's leading statements, comments and blank lines as they stand, then its tables. */
function splitToml(text: string) {
  const lines = text.split("\n");
  const statements: Array<{ readonly key: string | undefined; readonly text: string }> = [];
  let at = 0;
  while (at < lines.length && !/^\s*\[/.test(lines[at]!)) {
    const fence = /^[^#=]*=\s*('''|""")/.exec(lines[at]!)?.[1];
    let end = at + 1;
    for (; end <= lines.length; end += 1) {
      // Cheap to skip: a long prompt cannot end before its closing quotes.
      if (fence !== undefined && end < lines.length && !lines[end - 1]!.includes(fence)) continue;
      const statement = lines.slice(at, end).join("\n");
      try {
        statements.push({ key: Object.keys(parseToml(statement))[0], text: statement });
        break;
      } catch {
        continue;
      }
    }
    if (end > lines.length) return undefined;
    at = end;
  }
  return { statements, tables: lines.slice(at) };
}

/** `previous` with only the changed top-level keys rewritten, or undefined when that is not possible. */
function editToml(previous: string, changed: ReturnType<typeof changedFields>): string | undefined {
  const split = splitToml(previous.replace(/\r\n/g, "\n"));
  if (split === undefined) return undefined;
  const values = new Map(changed);
  const added = new Set(changed.flatMap(([key, value]) => (value === undefined ? [] : [key])));
  const top = split.statements.flatMap(({ key, text }) => {
    if (key === undefined || !values.has(key)) return [text];
    const value = values.get(key);
    added.delete(key);
    return value === undefined ? [] : [tomlStatement(key, value)];
  });
  const blanks: Array<string> = [];
  while (top.at(-1)?.trim() === "") blanks.push(top.pop()!);
  return [
    ...top,
    ...[...added].map((key) => tomlStatement(key, values.get(key)!)),
    ...blanks,
    ...split.tables,
  ]
    .join("\n")
    .trimEnd()
    .concat("\n");
}

/** With `previous`, a file's text, only what differs from it is rewritten. */
export function renderAgentFile(
  harness: LibraryHarness,
  file: AgentFile,
  yaml: Yaml,
  previous?: string,
): string {
  const fields = fieldsOf(harness, file);
  const prompt = promptWithSkills(file.prompt, file.skillPaths);
  const before =
    previous === undefined ? undefined : parseAgentFile(harness, previous, file.name, yaml);
  const usable = previous !== undefined && before !== undefined && before.problem === undefined;
  const changed = usable ? changedFields(fieldsOf(harness, before), fields) : [];
  const samePrompt = usable && promptWithSkills(before.prompt, before.skillPaths) === prompt;
  if (usable && samePrompt && changed.length === 0) return previous;
  if (harness !== "codex") {
    const old = usable ? parseFrontmatter(yaml, previous) : undefined;
    if (old?.source === undefined) {
      return `---\n${yaml.stringify(fields, { lineWidth: 0 })}---\n\n${prompt}\n`;
    }
    let head = old.source.trimEnd().concat("\n");
    if (changed.length > 0) {
      // Plain numbers would round a value too large for one.
      const document = yaml.parseDocument(old.source, { intAsBigInt: true, logLevel: "error" });
      for (const [key, value] of changed) {
        if (value === undefined) document.delete(key);
        else document.set(key, value);
      }
      const flowCollectionPadding = !/[[{][^\s\]}]/.test(old.source);
      head = document.toString({ lineWidth: 0, flowCollectionPadding });
    }
    return `---\n${head}---\n${samePrompt ? old.body : `\n${prompt}\n`}`;
  }
  if (usable) {
    const edits = samePrompt ? changed : [...changed, ["developer_instructions", prompt] as const];
    const edited = editToml(previous, edits);
    const back =
      edited === undefined ? undefined : parseAgentFile(harness, edited, file.name, yaml);
    if (edited !== undefined && canonicalJson(back) === canonicalJson(file)) return edited;
  }
  const { name, description, ...rest } = fields;
  return [
    ...(/^(?:[ \t]*#[^\n]*\n)+/.exec((previous ?? "").replace(/\r\n/g, "\n")) ?? []).map((text) =>
      text.trimEnd(),
    ),
    stringifyToml({ name, description }).trimEnd(),
    tomlStatement("developer_instructions", prompt),
    stringifyToml(rest),
  ]
    .join("\n")
    .trimEnd()
    .concat("\n");
}

/** `text` with only the paths in its skill block changed, or rendered anew where they are escaped. */
export function renderSkillPaths(
  harness: LibraryHarness,
  file: AgentFile,
  skillPaths: ReadonlyArray<string>,
  yaml: Yaml,
  text: string,
): string {
  const next = { ...file, skillPaths };
  const start = text.indexOf(BLOCK_START);
  const end = text.indexOf(BLOCK_END, start);
  const renamed = new Map(file.skillPaths.map((from, index) => [from, skillPaths[index]!]));
  const block = text
    .slice(start, end)
    .replace(/^- (.*?)([ \t\r]*)$/gm, (line, from: string, space: string) => {
      const to = renamed.get(from.trim());
      return to === undefined ? line : `- ${to}${space}`;
    });
  const edited = `${text.slice(0, start)}${block}${text.slice(end)}`;
  return canonicalJson(parseAgentFile(harness, edited, file.name, yaml)) === canonicalJson(next)
    ? edited
    : renderAgentFile(harness, next, yaml, text);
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
