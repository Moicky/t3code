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

describe("skill files", () => {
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
