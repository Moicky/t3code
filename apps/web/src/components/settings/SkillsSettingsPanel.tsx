import type { LibraryRow } from "@t3tools/client-runtime/agent-library-sync";
import {
  base64ByteLength,
  isLibraryItemName,
  otherSkillFiles,
  skillHeader,
  skillText,
  withSkillText,
} from "@t3tools/client-runtime/agent-library-form";
import type {
  LibraryHarness,
  LibrarySkill,
  LibrarySkillSource,
  LibrarySourceSkill,
} from "@t3tools/contracts/agentLibrary";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T, useGT, useMessages } from "gt-react";
import { DownloadIcon, PlusIcon } from "lucide-react";
import { type ReactNode, useId, useState } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { formatBytes } from "../../lib/formatBytes";
import {
  checkSkillUpdates,
  inspectSkillSource,
  installSkills,
  saveLibraryItem,
  useAgentLibrary,
  type AgentLibraryView,
} from "../../state/agentLibrary";
import { formatEnvironmentQueryError } from "../../state/query";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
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
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import {
  HARNESS_NAMES,
  initialSyncChoice,
  LibraryField,
  LibraryItemRow,
  LibraryPage,
  resolveSyncChoice,
  SyncPicker,
  useListText,
  useShowCopyFailures,
} from "./AgentLibraryParts";

const HARNESSES: ReadonlyArray<LibraryHarness> = ["claude", "codex", "antigravity"];

type SkillDialog =
  | { readonly kind: "install" }
  | {
      readonly kind: "edit";
      /** Null for a new skill. */
      readonly row: LibraryRow | null;
      readonly saved: LibrarySkill | null;
      readonly digest: string | null;
    };

interface SkillUpdate {
  readonly environmentId: EnvironmentId;
  readonly name: string;
  readonly source: LibrarySkillSource;
}

const skillEntries = (row: LibraryRow) =>
  row.copies.flatMap(({ entry }) => ("usedBy" in entry ? [entry] : []));
const usedBy = (row: LibraryRow) => [
  ...new Set(skillEntries(row).flatMap((entry) => entry.usedBy)),
];

export function SkillsSettingsPanel() {
  const gt = useGT();
  const m = useMessages();
  const list = useListText();
  const library = useAgentLibrary("skill");
  const [dialog, setDialog] = useState<SkillDialog | null>(null);
  // A save that ends after its form was closed must not close the next one.
  const close = () => setDialog((current) => (current === dialog ? null : current));
  const [updates, setUpdates] = useState<ReadonlyArray<SkillUpdate>>([]);
  const [busy, setBusy] = useState(false);
  const showCopyFailures = useShowCopyFailures(library);
  const { rows, writable } = library;
  // One machine answers for each skill: the one its newest copy is on.
  const sourced = rows.filter(
    (row) =>
      writable.has(row.newest.environmentId) &&
      "source" in row.newest.entry &&
      row.newest.entry.source !== undefined,
  );
  const updateFor = (row: LibraryRow) =>
    updates.find(
      ({ environmentId, name }) => name === row.name && environmentId === row.newest.environmentId,
    );

  const check = async () => {
    setBusy(true);
    const machines = [...new Set(sourced.map((row) => row.newest.environmentId))];
    const results = await Promise.all(
      machines.map(async (environmentId) => ({
        environmentId,
        result: await checkSkillUpdates(environmentId),
      })),
    );
    setBusy(false);
    const found = results
      .flatMap(({ environmentId, result }) =>
        result._tag === "Success"
          ? result.value.updates.map((update) => ({ ...update, environmentId }))
          : [],
      )
      .filter((update) =>
        sourced.some(
          ({ name, newest }) =>
            name === update.name && newest.environmentId === update.environmentId,
        ),
      );
    setUpdates(found);
    const failures = results.flatMap(({ result }) =>
      result._tag === "Failure"
        ? [formatEnvironmentQueryError(result.cause, m)]
        : result.value.failures.map(({ repository, message }) => `${repository}: ${message}`),
    );
    if (failures.length > 0) {
      toastManager.add({
        type: "warning",
        title: gt`Some skills could not be checked`,
        description: [...new Set(failures)].join("\n"),
      });
    } else if (found.length === 0) {
      toastManager.add({ type: "success", title: gt`All skills are up to date` });
    }
  };

  const install = async (targets: ReadonlyArray<LibraryRow>) => {
    const confirmed = await requestConfirmDialog(
      gt`Update ${{ skills: list(targets.map(({ name }) => name)) }}? This replaces the skill's files, including changes you made to them.`,
    );
    if (confirmed !== true) return;
    setBusy(true);
    const failures: string[] = [];
    for (const row of targets) {
      const update = updateFor(row);
      if (update === undefined || !isLibraryItemName(row.name)) continue;
      const { failure, copyFailures } = await installSkills(update.environmentId, [
        {
          name: row.name,
          source: update.source,
          harnesses: row.harnesses,
          scope: row.scope ?? { kind: "machine" },
          expectedDigest: row.newest.entry.digest,
          row,
        },
      ]);
      showCopyFailures(copyFailures);
      if (failure !== null) {
        failures.push(`${row.name}: ${formatEnvironmentQueryError(failure, m)}`);
      } else setUpdates((current) => current.filter((other) => other !== update));
    }
    setBusy(false);
    if (failures.length > 0) {
      toastManager.add({
        type: "error",
        title: gt`Some skills could not be updated`,
        description: failures.join("\n"),
      });
    }
  };

  const updatable = rows.filter((row) => updateFor(row) !== undefined);
  return (
    <>
      <LibraryPage
        library={library}
        searchId="library-skills"
        description={
          <T>
            Instructions agents load when a task needs them. Where you turn a skill on also applies
            in the terminal, not only in T3 Code.
          </T>
        }
        empty={<T>No skills yet.</T>}
        actions={
          <>
            {updatable.length > 1 ? (
              <Button size="sm" disabled={busy} onClick={() => void install(updatable)}>
                <T>Update all</T>
              </Button>
            ) : null}
            {sourced.length > 0 ? (
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                aria-busy={busy}
                onClick={() => void check()}
              >
                <T>Check for updates</T>
              </Button>
            ) : null}
            <Button size="sm" variant="outline" onClick={() => setDialog({ kind: "install" })}>
              <DownloadIcon aria-hidden />
              <T>Install from GitHub</T>
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => setDialog({ kind: "edit", row: null, saved: null, digest: null })}
            >
              <PlusIcon aria-hidden />
              <T>New skill</T>
            </Button>
          </>
        }
      >
        {rows.map((row) => {
          const agents = usedBy(row);
          return (
            <LibraryItemRow
              key={row.name}
              row={row}
              library={library}
              harnessText={
                row.harnesses.length > 0
                  ? list(row.harnesses.map((harness) => HARNESS_NAMES[harness]))
                  : agents.length > 0
                    ? gt`Only for ${{ agents: list(agents) }}`
                    : gt`No agents use it yet`
              }
              removeNote={
                agents.length > 0
                  ? gt`These agents use it: ${{ agents: list(agents) }}.`
                  : undefined
              }
              actions={
                updateFor(row) === undefined ? null : (
                  <Button size="sm" disabled={busy} onClick={() => void install([row])}>
                    <T context="verb, installs a newer version">Update</T>
                  </Button>
                )
              }
              onEdit={({ item, digest }, row) => {
                if (item.kind === "skill") {
                  setDialog({ kind: "edit", row, saved: item.skill, digest });
                }
              }}
            />
          );
        })}
      </LibraryPage>
      <Dialog
        open={dialog !== null}
        onOpenChange={(open) => {
          if (!open) setDialog(null);
        }}
      >
        <DialogPopup className="max-w-2xl">
          {dialog === null ? null : dialog.kind === "install" ? (
            <InstallForm library={library} onClose={close} />
          ) : (
            <SkillForm
              key={dialog.row?.name ?? ""}
              session={dialog}
              library={library}
              onClose={close}
            />
          )}
        </DialogPopup>
      </Dialog>
    </>
  );
}

type Availability = "on" | "agents" | "off";

interface AvailabilityChoice {
  readonly mode: Availability;
  readonly harnesses: ReadonlyArray<LibraryHarness>;
}

const chosenHarnesses = ({ mode, harnesses }: AvailabilityChoice) =>
  mode === "on" ? harnesses : [];

function AvailabilityPicker({
  value,
  agents,
  onChange,
}: {
  readonly value: AvailabilityChoice;
  /** Agents that name the skill. */
  readonly agents: ReadonlyArray<string>;
  readonly onChange: (next: AvailabilityChoice) => void;
}) {
  const gt = useGT();
  const list = useListText();
  return (
    <div className="grid gap-2">
      <Label render={<span />}>
        <T>Who can use it</T>
      </Label>
      <ToggleGroup
        aria-label={gt`Who can use it`}
        value={[value.mode]}
        onValueChange={([mode]) => {
          if (mode === "on" || mode === "agents" || mode === "off") onChange({ ...value, mode });
        }}
      >
        <ToggleGroupItem value="on">
          <T context="a skill every session can use">On</T>
        </ToggleGroupItem>
        <ToggleGroupItem value="agents">
          <T>Only chosen agents</T>
        </ToggleGroupItem>
        <ToggleGroupItem value="off" disabled={agents.length > 0}>
          <T context="a skill no agent can use">Off</T>
        </ToggleGroupItem>
      </ToggleGroup>
      {value.mode === "on" ? (
        <div className="flex flex-wrap gap-4">
          {HARNESSES.map((harness) => (
            <label key={harness} className="flex items-center gap-2 text-sm">
              <Checkbox
                checked={value.harnesses.includes(harness)}
                onCheckedChange={(checked) =>
                  onChange({
                    ...value,
                    harnesses: HARNESSES.filter((candidate) =>
                      candidate === harness ? checked : value.harnesses.includes(candidate),
                    ),
                  })
                }
              />
              {HARNESS_NAMES[harness]}
            </label>
          ))}
        </div>
      ) : null}
      <p className="text-xs text-muted-foreground">
        {value.mode === "on" ? (
          <T>This also applies when you use these in the terminal.</T>
        ) : value.mode === "off" ? (
          <T>The files stay, but nothing loads them.</T>
        ) : agents.length > 0 ? (
          gt`Used by ${{ agents: list(agents) }}. To turn it off, remove it from them first.`
        ) : (
          <T>Choose this skill in an agent on the Custom agents page.</T>
        )}
      </p>
    </div>
  );
}

function FormProblems({ problems }: { readonly problems: ReadonlyArray<string | null> }) {
  return problems.map((text) =>
    text === null ? null : (
      <p key={text} role="alert" className="text-sm text-destructive-foreground">
        {text}
      </p>
    ),
  );
}

function FileList({
  files,
}: {
  readonly files: ReadonlyArray<{ readonly path: string; readonly size: number }>;
}) {
  return (
    <ul dir="ltr" className="grid gap-1 font-mono text-xs text-muted-foreground">
      {files.map(({ path, size }) => (
        <li key={path} className="flex justify-between gap-4">
          <span className="min-w-0 break-all">{path}</span>
          <span className="shrink-0">{formatBytes(size)}</span>
        </li>
      ))}
    </ul>
  );
}

const NEW_SKILL = "---\nname: \ndescription: \n---\n\n";

function SkillForm({
  session: { row, saved, digest },
  library,
  onClose,
}: {
  readonly session: Extract<SkillDialog, { kind: "edit" }>;
  readonly library: AgentLibraryView;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const formId = useId();
  const files = saved?.files ?? [];
  const agents = row === null ? [] : usedBy(row);
  const savedText = saved === null ? NEW_SKILL : skillText(saved.files);
  const [text, setText] = useState(savedText ?? "");
  const edited = savedText !== null && text !== savedText;
  const [availability, setAvailability] = useState<AvailabilityChoice>({
    mode:
      saved === null || saved.harnesses.length > 0 ? "on" : agents.length > 0 ? "agents" : "off",
    harnesses: saved === null || saved.harnesses.length === 0 ? HARNESSES : saved.harnesses,
  });
  const [sync, setSync] = useState(() => initialSyncChoice(library, row));
  const [attempted, setAttempted] = useState(false);
  const showCopyFailures = useShowCopyFailures(library);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const target = resolveSyncChoice(sync, library.writable);
  const harnesses = chosenHarnesses(availability);
  const { name, hasDescription } = skillHeader(text);
  const textProblem =
    saved !== null && name !== saved.name && edited
      ? gt`The name in the header has to stay ${{ name: saved.name }}.`
      : saved !== null
        ? null
        : !isLibraryItemName(name) || !hasDescription
          ? gt`The header needs a description and a name with lowercase letters, digits, - and _.`
          : library.rows.some((other) => other.name === name)
            ? gt`This name is already in use.`
            : null;
  const harnessProblem =
    availability.mode === "on" && harnesses.length === 0
      ? gt`Turn on at least one of Claude, Codex and Antigravity.`
      : null;

  const submit = async () => {
    setAttempted(true);
    if (target === null || textProblem !== null || harnessProblem !== null) return;
    setSaving(true);
    setFailure(null);
    const result = await saveLibraryItem({
      row,
      ...target,
      item: {
        kind: "skill",
        skill: {
          ...saved,
          name: saved?.name ?? name,
          files: saved !== null && !edited ? files : withSkillText(files, text),
          harnesses,
        },
      },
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

  const others = otherSkillFiles(files);
  return (
    <>
      <DialogHeader>
        <DialogTitle>{row === null ? gt`New skill` : gt`Edit ${{ name: row.name }}`}</DialogTitle>
        <DialogDescription>
          <T>Skills can make agents run commands on the machines they are on.</T>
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
          {savedText === null ? (
            <p className="text-sm text-muted-foreground">
              <T>SKILL.md is not UTF-8 text, so it can't be edited here.</T>
            </p>
          ) : (
            <LibraryField
              // oxlint-disable-next-line t3code/no-untranslated-copy -- a file name
              label="SKILL.md"
              hint={
                saved === null ? <T>Write the skill here or paste a SKILL.md you have.</T> : null
              }
              problem={attempted ? textProblem : null}
            >
              {(control) => (
                <Textarea
                  {...control}
                  rows={12}
                  value={text}
                  spellCheck={false}
                  aria-invalid={attempted && textProblem !== null}
                  onChange={(event) => setText(event.target.value)}
                />
              )}
            </LibraryField>
          )}
          {others.length > 0 ? (
            <div className="grid gap-2">
              <Label render={<span />}>
                <T>Other files</T>
              </Label>
              <FileList
                files={others.map(({ path, contentBase64 }) => ({
                  path,
                  size: base64ByteLength(contentBase64),
                }))}
              />
            </div>
          ) : null}
          <AvailabilityPicker value={availability} agents={agents} onChange={setAvailability} />
          <SyncPicker library={library} value={sync} editing={row !== null} onChange={setSync} />
          <FormProblems
            problems={[
              attempted ? harnessProblem : null,
              attempted && target === null ? gt`Choose a machine that is connected.` : null,
              failure,
            ]}
          />
        </form>
      </DialogPanel>
      <SubmitFooter formId={formId} busy={saving} onClose={onClose}>
        <T>Save</T>
      </SubmitFooter>
    </>
  );
}

function SubmitFooter({
  formId,
  busy,
  disabled = false,
  onClose,
  children,
}: {
  readonly formId: string;
  readonly busy: boolean;
  readonly disabled?: boolean;
  readonly onClose: () => void;
  readonly children: ReactNode;
}) {
  return (
    <DialogFooter variant="bare">
      <Button variant="outline" onClick={onClose}>
        <T>Cancel</T>
      </Button>
      <Button type="submit" form={formId} disabled={busy || disabled} aria-busy={busy}>
        {children}
      </Button>
    </DialogFooter>
  );
}

/** Finds the skills in a repository, shows their files, then installs the chosen ones. */
function InstallForm({
  library,
  onClose,
}: {
  readonly library: AgentLibraryView;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const list = useListText();
  const showCopyFailures = useShowCopyFailures(library);
  const formId = useId();
  const [source, setSource] = useState("");
  const [found, setFound] = useState<ReadonlyArray<LibrarySourceSkill> | null>(null);
  const [chosen, setChosen] = useState<ReadonlyArray<string>>([]);
  const [availability, setAvailability] = useState<AvailabilityChoice>({
    mode: "on",
    harnesses: HARNESSES,
  });
  const [sync, setSync] = useState(() => initialSyncChoice(library, null));
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const target = resolveSyncChoice(sync, library.writable);
  const harnesses = chosenHarnesses(availability);
  const existing = (name: string) => library.rows.find((row) => row.name === name);
  const replaced = chosen.filter((name) => existing(name) !== undefined);

  const inspect = async () => {
    const environmentId = target?.origin ?? [...library.writable][0];
    if (environmentId === undefined || source.trim() === "") return;
    setBusy(true);
    setFailure(null);
    const result = await inspectSkillSource(environmentId, source.trim());
    setBusy(false);
    if (result._tag === "Failure") {
      setFailure(formatEnvironmentQueryError(result.cause, m));
      return;
    }
    const { skills } = result.value;
    setFound(skills);
    setChosen(skills.length === 1 ? [skills[0]!.name] : []);
  };
  const install = async () => {
    if (target === null || found === null) return;
    const { origin, scope } = target;
    setBusy(true);
    setFailure(null);
    const { failure: failed, copyFailures } = await installSkills(
      origin,
      found
        .filter(({ name }) => chosen.includes(name))
        .map((skill) => ({
          name: skill.name,
          source: skill.source,
          harnesses,
          scope,
          expectedDigest:
            existing(skill.name)?.copies.find(({ environmentId }) => environmentId === origin)
              ?.entry.digest ?? null,
          row: existing(skill.name) ?? null,
        })),
    );
    setBusy(false);
    showCopyFailures(copyFailures);
    if (failed === null) onClose();
    else setFailure(formatEnvironmentQueryError(failed, m));
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          <T>Install from GitHub</T>
        </DialogTitle>
        <DialogDescription>
          <T>
            Skills can make agents run commands on your machines. Install only from people you trust
            and look at the files first.
          </T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <form
          id={formId}
          className="grid gap-5"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            void (found === null ? inspect() : install());
          }}
        >
          <LibraryField
            label={<T>Repository</T>}
            hint={<T>A GitHub address, a folder in a repository, or owner/repo.</T>}
          >
            {(control) => (
              <Input
                {...control}
                dir="ltr"
                value={source}
                autoComplete="off"
                spellCheck={false}
                placeholder="owner/repo"
                onChange={(event) => {
                  setSource(event.target.value);
                  setFound(null);
                }}
              />
            )}
          </LibraryField>
          {found === null ? null : found.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              <T>There are no skills in this repository.</T>
            </p>
          ) : (
            <>
              <ul className="grid max-h-80 gap-3 overflow-y-auto">
                {found.map((skill) => (
                  <li key={`${skill.source.path}:${skill.name}`} className="grid gap-1">
                    <label className="flex items-start gap-2 text-sm">
                      <Checkbox
                        checked={chosen.includes(skill.name)}
                        onCheckedChange={(checked) =>
                          setChosen((current) =>
                            checked
                              ? [...current, skill.name]
                              : current.filter((name) => name !== skill.name),
                          )
                        }
                      />
                      <span className="grid min-w-0 gap-0.5">
                        <span className="font-medium">{skill.name}</span>
                        <span className="line-clamp-3 text-xs text-muted-foreground">
                          {skill.description}
                        </span>
                      </span>
                    </label>
                    <div className="ps-6">
                      <Collapsible>
                        <CollapsibleTrigger className="text-xs text-muted-foreground underline">
                          {gt`Files (${{ count: skill.files.length }})`}
                        </CollapsibleTrigger>
                        <CollapsiblePanel>
                          <div className="pt-1">
                            <FileList files={skill.files} />
                          </div>
                        </CollapsiblePanel>
                      </Collapsible>
                    </div>
                  </li>
                ))}
              </ul>
              <AvailabilityPicker value={availability} agents={[]} onChange={setAvailability} />
              <SyncPicker library={library} value={sync} editing={false} onChange={setSync} />
            </>
          )}
          <FormProblems
            problems={[
              replaced.length > 0
                ? gt`This replaces ${{ skills: list(replaced) }}, which you already have.`
                : null,
              found !== null && target === null ? gt`Choose a machine that is connected.` : null,
              failure,
            ]}
          />
        </form>
      </DialogPanel>
      <SubmitFooter
        formId={formId}
        busy={busy}
        disabled={
          found === null
            ? source.trim() === ""
            : chosen.length === 0 ||
              target === null ||
              (availability.mode === "on" && harnesses.length === 0)
        }
        onClose={onClose}
      >
        {found === null ? <T>Find skills</T> : <T>Install</T>}
      </SubmitFooter>
    </>
  );
}
