import type { LibraryAgent } from "@t3tools/contracts/agentLibrary";
import { describe, expect, it } from "vite-plus/test";

import {
  agentDraft,
  agentDraftProblem,
  agentFromDraft,
  skillHeader,
  skillText,
  withSkillText,
} from "./agentLibraryForm.ts";

const agent: LibraryAgent = {
  name: "reviewer",
  description: "Reviews changes",
  prompt: "Review.\n",
  skills: ["lint"],
  claude: {
    model: "opus",
    tools: ["Read", "Bash(git add:*, git commit:*)"],
    disallowedTools: [],
    mcpServers: ["github", { local: { command: "npx" } }],
    maxTurns: 5,
    background: false,
    extra: { hooks: { Stop: [] } },
  },
  codex: { effort: "high", extra: { sandbox_mode: "read-only" } },
};

describe("agent form", () => {
  it("saves an untouched agent as it was, with the fields the form does not know", () => {
    const draft = agentDraft(agent);
    expect(agentDraftProblem(draft, new Set())).toBeNull();
    expect(agentFromDraft(draft, agent)).toEqual(agent);
  });

  it("drops cleared fields and harnesses, and refuses MCP servers that are not a list", () => {
    const draft = agentDraft(agent);
    const edited = {
      ...draft,
      claude: { ...draft.claude, model: "", maxTurns: "", mcpServers: "" },
      codex: { ...draft.codex, enabled: false },
    };
    const { model: _model, maxTurns: _turns, mcpServers: _servers, ...claude } = agent.claude!;
    const { codex: _codex, ...rest } = agent;
    expect(agentFromDraft(edited, agent)).toEqual({ ...rest, claude });
    for (const mcpServers of ["{", '{"github":{}}', "[1]"]) {
      const invalid = { ...draft, claude: { ...draft.claude, mcpServers } };
      expect(agentDraftProblem(invalid, new Set())).toBe("mcpServers");
    }
  });
});

describe("tool lists", () => {
  it("splits at top-level commas only, and keeps a saved list that was not changed", () => {
    const tools = ["Read, Write", "Bash(foo(x), bar(y))"];
    const saved = { ...agent, claude: { tools } };
    const draft = agentDraft(saved);
    expect(agentFromDraft(draft, saved).claude?.tools).toEqual(tools);
    const edited = { ...draft, claude: { ...draft.claude, tools: "Bash(foo(x), bar(y)), Edit" } };
    expect(agentFromDraft(edited, saved).claude?.tools).toEqual(["Bash(foo(x), bar(y))", "Edit"]);
  });
});

describe("skill files", () => {
  it("keeps Windows line endings and does not read other encodings as text", () => {
    const files = withSkillText([], "a\n");
    const windows = [{ ...files[0]!, contentBase64: btoa("a\r\nb\r\n") }];
    expect(skillText(withSkillText(windows, "a\nc\n"))).toBe("a\r\nc\r\n");
    expect(skillText([{ path: "SKILL.md", contentBase64: btoa("caf\xe9") }])).toBeNull();
  });

  it("reads the header as YAML, or line by line when it is not", () => {
    const header = (fields: string) => skillHeader(`---\n${fields}\n---\n`);
    expect(header("name: lint # c\ndescription: x")).toEqual({
      name: "lint",
      hasDescription: true,
    });
    expect(header("name: lint\ndescription: Use when: x")).toEqual({
      name: "lint",
      hasDescription: true,
    });
  });

  it("replaces only SKILL.md and reads the name from its header", () => {
    const script = { path: "run.sh", contentBase64: "AAEC", executable: true };
    const text = '---\nname: "lint"\ndescription: >\n  Prüft Code\n---\nname: other\n';
    const files = withSkillText([script], text);
    expect(files).toContainEqual(script);
    expect(skillText(files)).toBe(text);
    expect(skillHeader(text)).toEqual({ name: "lint", hasDescription: true });
    expect(skillHeader("# No header\nname: x")).toEqual({ name: "", hasDescription: false });
  });
});
