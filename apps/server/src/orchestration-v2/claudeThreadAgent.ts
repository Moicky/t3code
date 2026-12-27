import {
  HOOK_EVENTS,
  type AgentDefinition,
  type McpHttpServerConfig,
  type McpSSEServerConfig,
  type McpStdioServerConfig,
} from "@anthropic-ai/claude-agent-sdk";
import type { LibraryAgent } from "@t3tools/contracts/agentLibrary";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

type McpServerConfig = McpStdioServerConfig | McpHttpServerConfig | McpSSEServerConfig;

const T3_MCP_SERVER = "t3-code";
const seconds = Schema.optionalKey(Schema.Number.check(Schema.isGreaterThan(0)));
const text = Schema.optionalKey(Schema.String);

// Claude Code drops a whole inline agent over one bad field, then runs a repository's agent of
// that name or none at all. So what goes through here is exactly what it was seen to accept.
const strict = { onExcessProperty: "error" } as const;
const decodeHooks = Schema.decodeUnknownOption(
  Schema.Record(
    Schema.Literals(HOOK_EVENTS),
    Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          matcher: text,
          hooks: Schema.Array(
            Schema.Union([
              Schema.Struct({
                type: Schema.Literal("command"),
                command: Schema.String,
                timeout: seconds,
              }),
              Schema.Struct({
                type: Schema.Literal("prompt"),
                prompt: Schema.String,
                timeout: seconds,
              }),
            ]),
          ),
        }),
      ),
    ),
  ),
  strict,
);
const server = {
  timeout: Schema.optionalKey(Schema.Number),
  alwaysLoad: Schema.optionalKey(Schema.Boolean),
};
const values = Schema.optionalKey(Schema.Record(Schema.String, Schema.String));
const decodeServerConfig = Schema.decodeUnknownOption(
  Schema.Union([
    Schema.Struct({
      ...server,
      type: Schema.optionalKey(Schema.Literal("stdio")),
      command: Schema.String,
      args: Schema.optionalKey(Schema.Array(Schema.String)),
      env: values,
    }),
    Schema.Struct({
      ...server,
      type: Schema.Literals(["http", "sse"]),
      url: Schema.String,
      headers: values,
    }),
  ]),
  strict,
);
const isTextList = Schema.is(Schema.Array(Schema.String));
const isMemory = Schema.is(Schema.Literals(["user", "project", "local"]));
const isEffort = Schema.is(Schema.Literals(["low", "medium", "high", "xhigh", "max"]));

export interface ClaudeThreadAgent {
  readonly definition: AgentDefinition;
  /** Claude connects an agent's own servers only for a subagent, so the session gets them. */
  readonly mcpServers: Record<string, McpServerConfig>;
}

/**
 * The definition as a session's inline agent, or why it cannot be one.
 *
 * `permissionMode` stays out: the thread's mode decides. `initialPrompt` does too, since Claude
 * sends it as a turn of its own that T3 Code did not start.
 */
export function claudeThreadAgent(agent: LibraryAgent): ClaudeThreadAgent | string {
  const {
    model,
    effort,
    tools,
    disallowedTools,
    mcpServers: servers = [],
    maxTurns,
    memory,
    background,
    extra = {},
  } = agent.claude ?? {};
  const mcpServers: Record<string, McpServerConfig> = {};
  const serverNames: Array<string> = [];
  for (const entry of servers) {
    if (typeof entry === "string") {
      serverNames.push(entry);
      continue;
    }
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      return "one of its mcpServers entries is not a server";
    }
    for (const [name, config] of Object.entries(entry)) {
      // T3 Code's own server keeps its name.
      if (name === T3_MCP_SERVER) continue;
      if (Option.isNone(decodeServerConfig(config))) {
        return `T3 Code cannot pass on its MCP server "${name}"`;
      }
      // Checked just above; the decoded copy is only a read-only view of the same fields.
      mcpServers[name] = config as unknown as McpServerConfig;
      serverNames.push(name);
    }
  }
  if (maxTurns !== undefined && maxTurns < 1) return "its maxTurns is not a positive number";
  const { hooks } = extra;
  if (hooks != null && Option.isNone(decodeHooks(hooks)))
    return "it has hooks T3 Code cannot pass on";
  const skills =
    typeof extra.skills === "string"
      ? extra.skills
          .split(",")
          .map((name) => name.trim())
          .filter(Boolean)
      : extra.skills;
  const reminder = extra.criticalSystemReminder_EXPERIMENTAL;
  const definition: AgentDefinition & { hooks?: unknown } = {
    description: agent.description,
    prompt: agent.prompt,
    ...(model === undefined ? {} : { model }),
    ...(isEffort(effort) ? { effort } : {}),
    // An allow list also hides MCP tools, T3 Code's own included.
    ...(tools === undefined
      ? {}
      : {
          tools: [
            ...new Set([
              ...tools,
              ...[T3_MCP_SERVER, ...serverNames].map(
                (name) => `mcp__${name.replace(/[^a-zA-Z0-9_-]/g, "_")}__*`,
              ),
            ]),
          ],
        }),
    ...(disallowedTools === undefined ? {} : { disallowedTools: [...disallowedTools] }),
    ...(maxTurns === undefined ? {} : { maxTurns }),
    ...(isMemory(memory) ? { memory } : {}),
    ...(background === undefined ? {} : { background }),
    ...(isTextList(skills) ? { skills: [...skills] } : {}),
    ...(typeof extra.omitClaudeMd === "boolean" ? { omitClaudeMd: extra.omitClaudeMd } : {}),
    ...(typeof extra.observer === "string" ? { observer: extra.observer } : {}),
    ...(typeof extra.observerMessage === "string"
      ? { observerMessage: extra.observerMessage }
      : {}),
    ...(typeof reminder === "string" ? { criticalSystemReminder_EXPERIMENTAL: reminder } : {}),
    // Absent from the SDK's type, but Claude Code runs them.
    ...(hooks == null ? {} : { hooks }),
  };
  return { definition, mcpServers };
}

/**
 * What a session that once ran as an agent resumes as. Without a name Claude Code brings the old
 * agent back from its transcript, and an empty prompt gives its normal session.
 */
export const CLAUDE_NO_AGENT = {
  name: "t3-code-default",
  definition: { description: "The session without a custom agent.", prompt: "" },
} satisfies { readonly name: string; readonly definition: AgentDefinition };
