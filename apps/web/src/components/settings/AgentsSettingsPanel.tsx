import type { LibraryRow } from "@t3tools/client-runtime/agent-library-sync";
import {
  agentDraft,
  agentDraftProblem,
  agentFromDraft,
  isLibraryItemName,
  type AgentDraft,
  type AgentDraftProblem,
} from "@t3tools/client-runtime/agent-library-form";
import type { LibraryAgent, LibraryHarness } from "@t3tools/contracts/agentLibrary";
import { T, useGT, useMessages, Var } from "gt-react";
import { PlusIcon } from "lucide-react";
import { type ReactNode, useId, useState } from "react";

import { saveLibraryItem, useAgentLibrary, type AgentLibraryView } from "../../state/agentLibrary";
import { formatEnvironmentQueryError } from "../../state/query";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import {
  HARNESS_NAMES,
  initialSyncChoice,
  LibraryChoice,
  LibraryField,
  LibraryItemRow,
  LibraryPage,
  resolveSyncChoice,
  SyncPicker,
  useListText,
  useShowCopyFailures,
} from "./AgentLibraryParts";

interface AgentSession {
  readonly id: number;
  /** Null for a new agent. */
  readonly row: LibraryRow | null;
  readonly saved: LibraryAgent | null;
  readonly digest: string | null;
}

export function AgentsSettingsPanel() {
  const list = useListText();
  const library = useAgentLibrary("agent");
  const [session, setSession] = useState<AgentSession | null>(null);
  const open = (next: Omit<AgentSession, "id">) =>
    setSession((current) => ({ ...next, id: (current?.id ?? 0) + 1 }));
  return (
    <>
      <LibraryPage
        library={library}
        searchId="custom-agents"
        description={
          <T>
            Agents you define once and use in Claude, Codex and Antigravity, on every machine you
            choose. They also work in the terminal.
          </T>
        }
        empty={<T>No custom agents yet.</T>}
        actions={
          <Button
            size="sm"
            variant="outline"
            onClick={() => open({ row: null, saved: null, digest: null })}
          >
            <PlusIcon aria-hidden />
            <T>New agent</T>
          </Button>
        }
      >
        {library.rows.map((row) => (
          <LibraryItemRow
            key={row.name}
            row={row}
            library={library}
            harnessText={list(row.harnesses.map((harness) => HARNESS_NAMES[harness]))}
            onEdit={({ item, digest }, row) => {
              if (item.kind === "agent") open({ row, saved: item.agent, digest });
            }}
          />
        ))}
      </LibraryPage>
      <Dialog
        open={session !== null}
        onOpenChange={(next) => {
          if (!next) setSession(null);
        }}
      >
        <DialogPopup className="max-w-2xl">
          {session === null ? null : (
            <AgentForm
              key={session.id}
              session={session}
              library={library}
              // A save that ends after its form was closed must not close the next one.
              onClose={() => setSession((current) => (current === session ? null : current))}
            />
          )}
        </DialogPopup>
      </Dialog>
    </>
  );
}

const CLAUDE_MODELS = ["inherit", "sonnet", "opus", "haiku", "fable"];
const ANTIGRAVITY_MODELS = ["inherit", "flash", "pro"];
const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const CODEX_EFFORTS = ["low", "medium", "high", "xhigh", "max", "ultra"];
const PERMISSION_MODES = [
  "default",
  "manual",
  "acceptEdits",
  "auto",
  "dontAsk",
  "bypassPermissions",
  "plan",
];
const MEMORIES = ["user", "project", "local"];
const COLORS = ["red", "blue", "green", "yellow", "purple", "orange", "pink", "cyan"];
const ISOLATIONS = ["worktree"];
const COMMAND_POLICIES = ["off", "auto", "eager", "sandbox"];
const MCP_EXAMPLE = '["github", {"docs": {"type": "http", "url": "https://example.com/mcp"}}]';

function useProblemText() {
  const gt = useGT();
  return (problem: AgentDraftProblem): string => {
    switch (problem) {
      case "name":
        return gt`Use lowercase letters, digits, - and _, up to 64 characters.`;
      case "name-taken":
        return gt`This name is already in use.`;
      case "description":
        return gt`Say when to use this agent.`;
      case "harness":
        return gt`Turn on at least one of Claude, Codex and Antigravity.`;
      case "mcpServers":
        return gt`Enter a JSON list of server names and configurations.`;
      case "maxTurns":
        return gt`Enter a whole number above 0.`;
    }
  };
}

function AgentForm({
  session,
  library,
  onClose,
}: {
  readonly session: AgentSession;
  readonly library: AgentLibraryView;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const problemText = useProblemText();
  const formId = useId();
  const { row, saved, digest } = session;
  const [draft, setDraft] = useState(() => agentDraft(saved));
  const [sync, setSync] = useState(() => initialSyncChoice(library, row));
  const [attempted, setAttempted] = useState(false);
  const showCopyFailures = useShowCopyFailures(library);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const target = resolveSyncChoice(sync, library.writable);
  const takenNames = new Set(row === null ? library.rows.map(({ name }) => name) : []);
  const problem = attempted ? agentDraftProblem(draft, takenNames) : null;
  const problemIn = (...fields: AgentDraftProblem[]) =>
    problem !== null && fields.includes(problem) ? problemText(problem) : null;

  const update = (patch: Partial<AgentDraft>) => setDraft((current) => ({ ...current, ...patch }));
  const claude = (patch: Partial<AgentDraft["claude"]>) =>
    setDraft((current) => ({ ...current, claude: { ...current.claude, ...patch } }));
  const codex = (patch: Partial<AgentDraft["codex"]>) =>
    setDraft((current) => ({ ...current, codex: { ...current.codex, ...patch } }));
  const antigravity = (patch: Partial<AgentDraft["antigravity"]>) =>
    setDraft((current) => ({ ...current, antigravity: { ...current.antigravity, ...patch } }));

  const saveOn = target?.origin ?? sync.origin;
  const skillsThere =
    library.libraries.find(({ environmentId }) => environmentId === saveOn)?.list.skills ?? [];
  const skillNames = [
    ...new Set([
      ...draft.skills,
      ...skillsThere
        .filter(({ name, problem: broken }) => broken === undefined && isLibraryItemName(name))
        .map(({ name }) => name),
    ]),
  ].toSorted();

  const submit = async () => {
    setAttempted(true);
    if (target === null || agentDraftProblem(draft, takenNames) !== null) return;
    setSaving(true);
    setFailure(null);
    const result = await saveLibraryItem({
      row,
      ...target,
      item: { kind: "agent", agent: agentFromDraft(draft, saved) },
      expectedDigest: digest,
    });
    setSaving(false);
    if (result.failure !== null) {
      setFailure(formatEnvironmentQueryError(result.failure, m));
      return;
    }
    showCopyFailures(result.copyFailures);
    onClose();
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>{row === null ? gt`New agent` : gt`Edit ${{ name: row.name }}`}</DialogTitle>
        <DialogDescription>
          <T>Agents can run commands on the machines they are on.</T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <form
          id={formId}
          className="grid gap-5"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <LibraryField label={<T>Name</T>} problem={problemIn("name", "name-taken")}>
            {(control) => (
              <Input
                {...control}
                dir="ltr"
                value={draft.name}
                disabled={row !== null}
                autoComplete="off"
                spellCheck={false}
                placeholder="code-reviewer"
                aria-invalid={problemIn("name", "name-taken") !== null}
                onChange={(event) => update({ name: event.target.value })}
              />
            )}
          </LibraryField>
          <LibraryField
            label={<T>Description</T>}
            hint={<T>Tells other agents when to hand work to this one.</T>}
            problem={problemIn("description")}
          >
            {(control) => (
              <Textarea
                {...control}
                rows={2}
                value={draft.description}
                aria-invalid={problemIn("description") !== null}
                onChange={(event) => update({ description: event.target.value })}
              />
            )}
          </LibraryField>
          <LibraryField label={<T context="an agent's instructions">Prompt</T>}>
            {(control) => (
              <Textarea
                {...control}
                rows={8}
                value={draft.prompt}
                onChange={(event) => update({ prompt: event.target.value })}
              />
            )}
          </LibraryField>
          <div className="grid gap-2">
            <Label render={<span />}>
              <T>Skills</T>
            </Label>
            {skillNames.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                <T>There are no skills on this machine yet.</T>
              </p>
            ) : (
              <div className="grid max-h-40 gap-2 overflow-y-auto sm:grid-cols-2">
                {skillNames.map((name) => (
                  <label key={name} className="flex min-w-0 items-center gap-2 text-sm">
                    <Checkbox
                      checked={draft.skills.includes(name)}
                      onCheckedChange={(checked) =>
                        update({
                          skills: checked
                            ? [...draft.skills, name]
                            : draft.skills.filter((skill) => skill !== name),
                        })
                      }
                    />
                    <span className="min-w-0 truncate">{name}</span>
                  </label>
                ))}
              </div>
            )}
          </div>

          <HarnessSection
            harness="claude"
            enabled={draft.claude.enabled}
            onEnabledChange={(enabled) => claude({ enabled })}
            own={
              <>
                <LibraryField label={<T>Blocked tools</T>}>
                  {(control) => (
                    <Input
                      {...control}
                      dir="ltr"
                      value={draft.claude.disallowedTools}
                      spellCheck={false}
                      // oxlint-disable-next-line t3code/no-untranslated-copy -- Claude's own tool names
                      placeholder="Write, Edit"
                      onChange={(event) => claude({ disallowedTools: event.target.value })}
                    />
                  )}
                </LibraryField>
                <LibraryField label={<T>Maximum turns</T>} problem={problemIn("maxTurns")}>
                  {(control) => (
                    <Input
                      {...control}
                      value={draft.claude.maxTurns}
                      inputMode="numeric"
                      aria-invalid={problemIn("maxTurns") !== null}
                      onChange={(event) => claude({ maxTurns: event.target.value })}
                    />
                  )}
                </LibraryField>
                <LibraryChoice
                  label={gt`Permission mode`}
                  value={draft.claude.permissionMode}
                  options={PERMISSION_MODES}
                  onChange={(permissionMode) => claude({ permissionMode })}
                />
                <LibraryChoice
                  label={gt({ context: "what an agent remembers between runs" })`Memory`}
                  value={draft.claude.memory}
                  options={MEMORIES}
                  onChange={(memory) => claude({ memory })}
                />
                <LibraryChoice
                  label={gt`Color`}
                  value={draft.claude.color}
                  options={COLORS}
                  onChange={(color) => claude({ color })}
                />
                <LibraryChoice
                  label={gt({ context: "where an agent works" })`Isolation`}
                  value={draft.claude.isolation}
                  options={ISOLATIONS}
                  onChange={(isolation) => claude({ isolation })}
                />
                <div className="sm:col-span-2">
                  <LibraryField
                    label={<T>MCP servers</T>}
                    hint={
                      <T>
                        A JSON list, for example <Var>{<code>{MCP_EXAMPLE}</code>}</Var>
                      </T>
                    }
                    problem={problemIn("mcpServers")}
                  >
                    {(control) => (
                      <Textarea
                        {...control}
                        dir="ltr"
                        rows={3}
                        value={draft.claude.mcpServers}
                        spellCheck={false}
                        aria-invalid={problemIn("mcpServers") !== null}
                        onChange={(event) => claude({ mcpServers: event.target.value })}
                      />
                    )}
                  </LibraryField>
                </div>
                <label className="flex items-center gap-2 text-sm sm:col-span-2">
                  <Checkbox
                    checked={draft.claude.background}
                    onCheckedChange={(background) => claude({ background })}
                  />
                  <T>Always run in the background</T>
                </label>
              </>
            }
          >
            <ModelField
              value={draft.claude.model}
              suggestions={CLAUDE_MODELS}
              onChange={(model) => claude({ model })}
            />
            <LibraryChoice
              label={gt`Effort`}
              value={draft.claude.effort}
              options={CLAUDE_EFFORTS}
              onChange={(effort) => claude({ effort })}
            />
            <ToolsField value={draft.claude.tools} onChange={(tools) => claude({ tools })} />
          </HarnessSection>

          <HarnessSection
            harness="codex"
            enabled={draft.codex.enabled}
            onEnabledChange={(enabled) => codex({ enabled })}
          >
            <ModelField
              value={draft.codex.model}
              suggestions={[]}
              onChange={(model) => codex({ model })}
            />
            <LibraryChoice
              label={gt`Effort`}
              value={draft.codex.effort}
              options={CODEX_EFFORTS}
              onChange={(effort) => codex({ effort })}
            />
          </HarnessSection>

          <HarnessSection
            harness="antigravity"
            enabled={draft.antigravity.enabled}
            onEnabledChange={(enabled) => antigravity({ enabled })}
            own={
              <LibraryChoice
                label={gt`Running commands`}
                value={draft.antigravity.commandExecutionPolicy}
                options={COMMAND_POLICIES}
                onChange={(commandExecutionPolicy) => antigravity({ commandExecutionPolicy })}
              />
            }
          >
            <ModelField
              value={draft.antigravity.model}
              suggestions={ANTIGRAVITY_MODELS}
              onChange={(model) => antigravity({ model })}
            />
            <ToolsField
              value={draft.antigravity.tools}
              onChange={(tools) => antigravity({ tools })}
            />
          </HarnessSection>

          <SyncPicker library={library} value={sync} editing={row !== null} onChange={setSync} />
          {[
            problemIn("harness"),
            attempted && target === null ? gt`Choose a machine that is connected.` : null,
            failure,
          ].map((text) =>
            text === null ? null : (
              <p key={text} role="alert" className="text-sm text-destructive-foreground">
                {text}
              </p>
            ),
          )}
        </form>
      </DialogPanel>
      <DialogFooter variant="bare">
        <Button variant="outline" onClick={onClose}>
          <T>Cancel</T>
        </Button>
        <Button type="submit" form={formId} disabled={saving} aria-busy={saving}>
          <T>Save</T>
        </Button>
      </DialogFooter>
    </>
  );
}

function HarnessSection({
  harness,
  enabled,
  onEnabledChange,
  own,
  children,
}: {
  readonly harness: LibraryHarness;
  readonly enabled: boolean;
  readonly onEnabledChange: (enabled: boolean) => void;
  /** Settings no other harness has. */
  readonly own?: ReactNode;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const name = HARNESS_NAMES[harness];
  return (
    <section className="grid gap-4 rounded-lg border p-4">
      <label className="flex items-center justify-between gap-4 text-sm font-medium">
        {name}
        <Switch checked={enabled} onCheckedChange={onEnabledChange} />
      </label>
      {enabled ? (
        <>
          <div className="grid gap-4 sm:grid-cols-2">{children}</div>
          {own === undefined ? null : (
            <>
              <p className="text-xs text-muted-foreground">
                {gt`Only ${{ harness: name }} supports these:`}
              </p>
              <div className="grid gap-4 sm:grid-cols-2">{own}</div>
            </>
          )}
        </>
      ) : null}
    </section>
  );
}

function ModelField({
  value,
  suggestions,
  onChange,
}: {
  readonly value: string;
  readonly suggestions: ReadonlyArray<string>;
  readonly onChange: (value: string) => void;
}) {
  const gt = useGT();
  const listId = useId();
  return (
    <LibraryField label={<T>Model</T>}>
      {(control) => (
        <>
          <Input
            {...control}
            dir="ltr"
            value={value}
            list={listId}
            autoComplete="off"
            spellCheck={false}
            placeholder={gt`Not set`}
            onChange={(event) => onChange(event.target.value)}
          />
          <datalist id={listId}>
            {suggestions.map((model) => (
              <option key={model} value={model} />
            ))}
          </datalist>
        </>
      )}
    </LibraryField>
  );
}

function ToolsField({
  value,
  onChange,
}: {
  readonly value: string;
  readonly onChange: (value: string) => void;
}) {
  return (
    <LibraryField
      label={<T context="what an agent may use">Tools</T>}
      hint={<T>Separate them with commas. Leave empty to allow all.</T>}
    >
      {(control) => (
        <Input
          {...control}
          dir="ltr"
          value={value}
          spellCheck={false}
          onChange={(event) => onChange(event.target.value)}
        />
      )}
    </LibraryField>
  );
}
