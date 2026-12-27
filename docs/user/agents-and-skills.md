# Custom agents and skills

Define an agent or a skill once and use it in Claude, Codex and Antigravity, on every machine
connected to T3 Code. T3 Code saves them in each tool's own folders, so they also work when you use
Claude, Codex or Antigravity in the terminal.

Find both in **Settings → Custom agents** and **Settings → Skills**, on desktop and the web. The
mobile app doesn't have these pages.

> **Agents and skills can run commands** on every machine they are on. Install skills only from people
> you trust, and look at the files first.

## Create an agent

1. In **Settings → Custom agents**, choose **New agent**.
2. Give it a name, a description that says when to use it, and a prompt.
3. Turn on Claude, Codex or Antigravity. Each has its own model and options.
4. Choose the machines it belongs on, then save.

The name can't change later.

You can also run a whole thread as an agent. In Codex and Antigravity the thread then uses the
agent's prompt, model and effort. An agent that limits tools, commands or the sandbox there works only as a
subagent, not as a whole thread.

The thread's permission mode replaces the agent's. For Claude, a thread also ignores the agent's
color, isolation and initial prompt, and doesn't run its `SessionStart` hooks. To go back to a normal
thread, choose **Stop using this agent** in the thread details.

## Add a skill

- **New skill**: write a `SKILL.md` or paste one. Its header needs a `name` and a `description`.
- **Install from GitHub**: enter a repository, choose the skills you want, and check their files.

**Check for updates** looks for newer versions of skills installed from GitHub. Updating replaces a
skill's files, including changes you made to them. Update skills here rather than with
`npx skills update`, which puts a second copy back in `~/.agents/skills` for skills that are not on
for every tool.

### Choose who can use a skill

- **On**: every session of the tools you select can use it, in T3 Code and in the terminal.
- **Only chosen agents**: normal sessions don't see it. Only agents that list it do.
- **Off**: the files stay, but nothing uses them.

A skill that agents use can't be removed. Take it off those agents first.

### Keep a skill for one agent

1. Open the skill, choose **Only chosen agents** and save.
2. Open the agent in **Custom agents**, select the skill and save.

The agent and its skill have to be on the same machines. If an agent's skill is missing on a machine,
T3 Code doesn't copy the agent there and tells you which skill it needs.

## Keep machines in sync

An agent or skill can live on one machine, on machines you choose, or on all of them. The newest edit
wins.

- **Offline machines** catch up the next time they and a machine with the change are both connected to
  an open T3 Code desktop app or web page. That includes removals.
- **Narrowing the machines** leaves existing copies in place. They stop updating.
- **Files changed outside T3 Code** are never overwritten. The page shows **Changed on** with the
  machine's name. Choose **Compare** and keep one version for all machines.
- **Separate copies on one machine**, such as those another installer makes for each tool, are fine
  while their files match. Editing the skill makes them one copy. If they differ, choose **Compare**
  and keep one.
- **Older servers** need an update before they can take part.

Agents and skills you made by hand appear in the list too. T3 Code leaves them on their machine until
you edit one and choose more machines.

## Related

- [MCP servers and skills](./tools.md): hide skills from T3 Code's agents in `settings.json`.
- [Subagents and delegation](./subagents.md)
