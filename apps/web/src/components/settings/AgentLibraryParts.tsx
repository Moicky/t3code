import {
  comparableCopies,
  differingCopies,
  sharedElsewhere,
  type LibraryRow,
} from "@t3tools/client-runtime/agent-library-sync";
import { libraryItemText } from "@t3tools/client-runtime/agent-library-form";
import { formatConjunctionList } from "@t3tools/client-runtime/list-format";
import type {
  LibraryGetResult,
  LibraryHarness,
  LibrarySyncScope,
} from "@t3tools/contracts/agentLibrary";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type * as Cause from "effect/Cause";
import { T, useGT, useLocale, useMessages, Var } from "gt-react";
import { Trash2Icon } from "lucide-react";
import { type ReactNode, useId, useState } from "react";

import {
  getLibraryItem,
  keepLibraryVersion,
  keepSkillCopy,
  openLibraryItem,
  removeLibraryItem,
  type AgentLibraryView,
  type LibraryChangeResult,
  type LibraryCopyFailure,
} from "../../state/agentLibrary";
import { formatEnvironmentQueryError } from "../../state/query";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { RemoveSettingsItemDialog } from "./SettingsItemRow";
import {
  SettingsLoadingNotice,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export const HARNESS_NAMES: Readonly<Record<LibraryHarness, string>> = {
  claude: "Claude",
  codex: "Codex",
  antigravity: "Antigravity",
};

export function useListText() {
  const locale = useLocale();
  const m = useMessages();
  return (items: ReadonlyArray<string>) => formatConjunctionList(items, locale, m);
}

const labelIn = (library: AgentLibraryView, environmentId: EnvironmentId) =>
  library.environments.find((environment) => environment.environmentId === environmentId)?.label ??
  environmentId;

function useShowFailure() {
  const gt = useGT();
  const m = useMessages();
  return (cause: Cause.Cause<unknown>) =>
    toastManager.add({
      type: "error",
      title: gt`That didn't work`,
      description: formatEnvironmentQueryError(cause, m),
    });
}

/** Says which machines still have their old copy after the item itself was saved. */
export function useShowCopyFailures(library: AgentLibraryView) {
  const gt = useGT();
  const m = useMessages();
  return (failures: ReadonlyArray<LibraryCopyFailure>) => {
    if (failures.length === 0) return;
    toastManager.add({
      type: "warning",
      title: gt`Saved, but not every copy could be changed`,
      description: failures
        .map(
          ({ environmentId, cause }) =>
            `${labelIn(library, environmentId)}: ${formatEnvironmentQueryError(cause, m)}`,
        )
        .join("\n"),
    });
  };
}

/** On its own machine only, whether it was made there or taken off the others. */
const onOneMachine = (scope: LibrarySyncScope | null) =>
  scope === null ||
  scope.kind === "machine" ||
  (scope.kind === "selected" && scope.environmentIds.length === 1);

const REASONS_TO_FIX_FIRST: ReadonlySet<string> = new Set(["missing-skill", "problem", "in-use"]);

/** The frame both pages share: the list, or why there is none. */
export function LibraryPage({
  library,
  searchId,
  description,
  empty,
  actions,
  children,
}: {
  readonly library: AgentLibraryView;
  readonly searchId: "custom-agents" | "library-skills";
  readonly description: ReactNode;
  readonly empty: ReactNode;
  readonly actions: ReactNode;
  readonly children: ReactNode;
}) {
  const m = useMessages();
  const gt = useGT();
  const list = useListText();
  const setting = useSearchableSetting()(searchId);
  const { libraries, writable, failures, needsUpdate, isLoading, rows } = library;
  const notes = [
    ...failures.map(({ label, cause }) => `${label}: ${formatEnvironmentQueryError(cause, m)}`),
    ...(needsUpdate.length > 0
      ? [
          gt`Update T3 Code to use this page with ${{ machines: list(needsUpdate.map(({ label }) => label)) }}.`,
        ]
      : []),
    ...(libraries.length > 0 && writable.size === 0
      ? [gt`This connection can only view the list. Changing it needs terminal access.`]
      : []),
  ];
  return (
    <SettingsPageContainer>
      <SettingsSection
        {...setting}
        description={description}
        headerAction={
          writable.size > 0 ? <div className="flex flex-wrap gap-2">{actions}</div> : null
        }
      >
        {notes.map((note) => (
          <p key={note} role="status" className="px-3 py-3 text-xs text-muted-foreground sm:px-4">
            {note}
          </p>
        ))}
        {rows.length > 0 ? (
          children
        ) : isLoading ? (
          <div className="px-3 py-3 sm:px-4">
            <SettingsLoadingNotice />
          </div>
        ) : libraries.length > 0 ? (
          <p className="px-3 py-3 text-sm text-muted-foreground sm:px-4">{empty}</p>
        ) : notes.length === 0 ? (
          <p className="px-3 py-3 text-sm text-muted-foreground sm:px-4">
            <T>No machine is connected.</T>
          </p>
        ) : null}
      </SettingsSection>
    </SettingsPageContainer>
  );
}

function useRowState(row: LibraryRow, library: AgentLibraryView) {
  const gt = useGT();
  const list = useListText();
  const conflict = row.conflicts[0];
  const details = row.conflicts.flatMap(({ reason, skill, agents, environmentId }) => {
    const machine = labelIn(library, environmentId);
    switch (reason) {
      case "missing-skill":
        return [
          gt`${{ machine }} needs the skill ${{ skill: skill ?? "" }} first. Sync it there too.`,
        ];
      case "unmanaged":
        return [gt`${{ machine }} already has a different item with this name.`];
      case "removed":
        return [gt`Removed on another machine, but changed on ${{ machine }}.`];
      case "differs":
        return [
          gt`${{ machine }} has the same version with different files. Update T3 Code on all machines, then compare them.`,
        ];
      case "in-use":
        return [
          gt`Removed on another machine, but still used on ${{ machine }} by ${{ agents: list(agents ?? []) }}.`,
        ];
      case "edited":
      case "problem":
        return [];
    }
  });
  for (const { environmentId, entry } of row.copies) {
    if (entry.problem !== undefined) {
      details.push(`${labelIn(library, environmentId)}: ${entry.problem}`);
    } else if ("copies" in entry && entry.copies !== undefined) {
      const machine = labelIn(library, environmentId);
      const folders = list(entry.copies.map(({ folder }) => folder));
      details.push(
        gt`${{ machine }} has the same files in ${{ folders }}. Editing the skill makes them one copy.`,
      );
    }
  }
  const { scope } = row;
  const inScope = ({ environmentId }: { readonly environmentId: EnvironmentId }) =>
    scope?.kind === "all" ||
    (scope?.kind === "selected" && scope.environmentIds.includes(environmentId));
  const offline = library.offline.filter(inScope);
  const needsUpdate = library.needsUpdate.filter(inScope);
  if (offline.length > 0) {
    details.push(
      gt`Changes reach ${{ machines: list(offline.map(({ label }) => label)) }} on the next connection.`,
    );
  }

  const badge =
    conflict !== undefined && !REASONS_TO_FIX_FIRST.has(conflict.reason)
      ? ({
          variant: "warning",
          label: gt`Changed on ${{ machine: labelIn(library, conflict.environmentId) }}`,
        } as const)
      : conflict !== undefined || row.copies.some(({ entry }) => entry.problem !== undefined)
        ? ({ variant: "warning", label: gt`Needs attention` } as const)
        : row.outdated.length > 0
          ? ({ variant: "info", label: gt`Out of date` } as const)
          : onOneMachine(scope)
            ? ({
                variant: "outline",
                label: row.copies.length > 1 ? gt`Not synced` : gt`This machine only`,
              } as const)
            : needsUpdate.length > 0
              ? ({ variant: "outline", label: gt`Machine needs an update` } as const)
              : offline.length > 0
                ? ({ variant: "outline", label: gt`Machine offline` } as const)
                : ({ variant: "success", label: gt`Synced` } as const);
  return { badge, details };
}

/** One item: what it is, where it is, and what stands between its copies. */
export function LibraryItemRow({
  row,
  library,
  harnessText,
  removeNote,
  actions,
  onEdit,
}: {
  readonly row: LibraryRow;
  readonly library: AgentLibraryView;
  readonly harnessText: string;
  readonly removeNote?: string | undefined;
  readonly actions?: ReactNode;
  readonly onEdit: (item: LibraryGetResult, row: LibraryRow) => void;
}) {
  const gt = useGT();
  const list = useListText();
  const showFailure = useShowFailure();
  const { badge, details } = useRowState(row, library);
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [comparison, setComparison] = useState<Comparison | null>(null);
  const { writable } = library;
  const { newest, name, kind } = row;
  const machines = list(row.copies.map(({ environmentId }) => labelIn(library, environmentId)));
  const removable = row.copies.filter(({ environmentId }) => writable.has(environmentId));
  const canReview =
    writable.size > 0 &&
    row.conflicts.some(({ reason }) => !REASONS_TO_FIX_FIRST.has(reason)) &&
    comparableCopies(row, writable).length > 0;
  const split = row.copies.find(
    ({ environmentId, entry }) => writable.has(environmentId) && differingCopies(entry).length > 0,
  );

  const edit = async () => {
    setBusy(true);
    const { row: current, result } = await openLibraryItem(row);
    setBusy(false);
    if (result._tag === "Failure") showFailure(result.cause);
    else onEdit(result.value, current);
  };
  const review = async () => {
    setBusy(true);
    const byDigest = Map.groupBy(comparableCopies(row, writable), ({ entry }) => entry.digest);
    const loaded = await Promise.all(
      [...byDigest.values()].map(async (copies) => ({
        title: list(copies.map(({ environmentId }) => labelIn(library, environmentId))),
        keep: ({ item, digest }: LibraryGetResult) =>
          keepLibraryVersion(row, writable, copies[0]!.environmentId, item, digest),
        result: await getLibraryItem(copies[0]!.environmentId, kind, name),
      })),
    );
    compare(loaded, null);
  };
  const reviewSplit = async (copy: LibraryRow["copies"][number]) => {
    setBusy(true);
    const byDigest = Map.groupBy(differingCopies(copy.entry), ({ digest }) => digest);
    const shared = sharedElsewhere(row, copy);
    const loaded = await Promise.all([
      ...[...byDigest].map(async ([digest, folders]) => ({
        title: list(folders.map(({ folder }) => folder)),
        keep: ({ item }: LibraryGetResult) => keepSkillCopy(row, copy, item, digest),
        result: await getLibraryItem(copy.environmentId, kind, name, folders[0]!.folder),
      })),
      ...(shared === undefined || byDigest.has(shared.entry.digest) ? [] : [shared]).map(
        async ({ environmentId }) => ({
          title: labelIn(library, environmentId),
          keep: ({ item, digest }: LibraryGetResult) => keepSkillCopy(row, copy, item, digest),
          result: await getLibraryItem(environmentId, kind, name),
        }),
      ),
    ]);
    compare(loaded, labelIn(library, copy.environmentId));
  };
  const compare = (
    loaded: ReadonlyArray<
      Omit<ItemVersion, "value"> & { readonly result: Awaited<ReturnType<typeof getLibraryItem>> }
    >,
    machine: string | null,
  ) => {
    setBusy(false);
    const failed = loaded.find(({ result }) => result._tag === "Failure")?.result;
    if (failed?._tag === "Failure") {
      showFailure(failed.cause);
      return;
    }
    setComparison({
      machine,
      versions: loaded.flatMap(({ result, ...version }) =>
        result._tag === "Success" ? [{ ...version, value: result.value }] : [],
      ),
    });
  };

  return (
    <>
      <SettingsRow
        title={
          <span className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="min-w-0 break-all">{name}</span>
            <Badge variant={badge.variant}>{badge.label}</Badge>
          </span>
        }
        description={newest.entry.description}
        status={
          <>
            <p>
              {harnessText} · <bdi>{machines}</bdi>
            </p>
            {details.map((detail) => (
              <p key={detail}>{detail}</p>
            ))}
          </>
        }
        control={
          <>
            {actions}
            {canReview || split !== undefined ? (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => void (split === undefined ? review() : reviewSplit(split))}
              >
                <T>Compare</T>
              </Button>
            ) : null}
            {writable.has(newest.environmentId) && newest.entry.problem === undefined ? (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                aria-label={gt`Edit ${{ name }}`}
                onClick={() => void edit()}
              >
                <T>Edit</T>
              </Button>
            ) : null}
            {removable.length > 0 ? (
              <Button
                size="icon-sm"
                variant="ghost-destructive"
                aria-label={gt`Remove ${{ name }}`}
                onClick={() => setRemoving(true)}
              >
                <Trash2Icon aria-hidden />
              </Button>
            ) : null}
          </>
        }
      />
      {removing ? (
        <RemoveSettingsItemDialog
          name={name}
          description={
            <>
              {gt`This deletes its files on ${{ machines: list(removable.map(({ environmentId }) => labelIn(library, environmentId))) }}. Synced machines that are offline remove it when they connect.`}
              {removeNote === undefined ? null : ` ${removeNote}`}
            </>
          }
          onRemove={async () => {
            const failure = await removeLibraryItem(row, writable, (users) =>
              list(
                users.map(
                  ({ agents, environmentId }) =>
                    gt`${{ agents: list(agents) }} on ${{ machine: labelIn(library, environmentId) }}`,
                ),
              ),
            );
            if (failure !== null) showFailure(failure);
            return failure === null;
          }}
          onClose={() => setRemoving(false)}
        />
      ) : null}
      <Dialog
        open={comparison !== null}
        onOpenChange={(open) => {
          if (!open) setComparison(null);
        }}
      >
        <DialogPopup className="max-w-5xl">
          {comparison === null ? null : (
            <VersionComparison
              name={name}
              library={library}
              comparison={comparison}
              onClose={() => setComparison(null)}
            />
          )}
        </DialogPopup>
      </Dialog>
    </>
  );
}

interface ItemVersion {
  /** The machines or folders that hold it. */
  readonly title: string;
  readonly value: LibraryGetResult;
  readonly keep: (value: LibraryGetResult) => Promise<LibraryChangeResult>;
}

interface Comparison {
  /** The one machine whose folders are compared, or null when it is between machines. */
  readonly machine: string | null;
  readonly versions: ReadonlyArray<ItemVersion>;
}

function VersionComparison({
  name,
  library,
  comparison: { machine, versions },
  onClose,
}: {
  readonly name: string;
  readonly library: AgentLibraryView;
  readonly comparison: Comparison;
  readonly onClose: () => void;
}) {
  const showFailure = useShowFailure();
  const showCopyFailures = useShowCopyFailures(library);
  const [saving, setSaving] = useState(false);
  const keep = async (version: ItemVersion) => {
    setSaving(true);
    const { failure, copyFailures } = await version.keep(version.value);
    setSaving(false);
    if (failure !== null) {
      showFailure(failure);
      return;
    }
    showCopyFailures(copyFailures);
    onClose();
  };
  return (
    <>
      <DialogHeader>
        <DialogTitle>{name}</DialogTitle>
        <DialogDescription>
          {machine === null ? (
            <T>
              The files differ between machines, so syncing stopped. The version you keep replaces
              the others.
            </T>
          ) : (
            <T>
              <Var>{machine}</Var> has separate copies of this skill, and their files differ. The
              version you keep replaces the others and works in the same tools.
            </T>
          )}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <div className="grid gap-4 md:auto-cols-fr md:grid-flow-col">
          {versions.map((version) => (
            <section key={version.title} className="grid min-w-0 content-start gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="min-w-0 text-sm font-medium wrap-anywhere">{version.title}</h3>
                <Button size="sm" disabled={saving} onClick={() => void keep(version)}>
                  <T>Keep this version</T>
                </Button>
              </div>
              <pre
                dir="ltr"
                className="max-h-96 overflow-auto rounded-md border bg-muted/30 p-3 text-xs whitespace-pre-wrap wrap-anywhere"
              >
                {libraryItemText(version.value.item)}
              </pre>
            </section>
          ))}
        </div>
      </DialogPanel>
    </>
  );
}

export interface SyncChoice {
  readonly kind: LibrarySyncScope["kind"];
  /** The machine the change is saved on first. */
  readonly origin: EnvironmentId | null;
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
}

/** Where an item starts: its own scope on the copy being edited, or every machine for a new one. */
export function initialSyncChoice(library: AgentLibraryView, row: LibraryRow | null): SyncChoice {
  if (row !== null) {
    const { scope, newest } = row;
    return {
      kind: scope === null || onOneMachine(scope) ? "machine" : scope.kind,
      origin: newest.environmentId,
      environmentIds: [
        ...new Set([
          newest.environmentId,
          ...(scope?.kind === "selected" ? scope.environmentIds : []),
        ]),
      ],
    };
  }
  const origin = [...library.writable][0] ?? null;
  return {
    kind: library.environments.length > 1 ? "all" : "machine",
    origin,
    environmentIds: origin === null ? [] : [origin],
  };
}

/** The machine to save on and the scope to save, or null when no chosen machine is reachable. */
export function resolveSyncChoice(
  { kind, origin, environmentIds }: SyncChoice,
  writable: ReadonlySet<EnvironmentId>,
): { readonly origin: EnvironmentId; readonly scope: LibrarySyncScope } | null {
  if (kind !== "selected") {
    return origin === null || !writable.has(origin) ? null : { origin, scope: { kind } };
  }
  const saveOn = [origin, ...environmentIds].find(
    (id) => id !== null && environmentIds.includes(id) && writable.has(id),
  );
  return saveOn ? { origin: saveOn, scope: { kind, environmentIds } } : null;
}

export function SyncPicker({
  library,
  value,
  editing,
  onChange,
}: {
  readonly library: AgentLibraryView;
  readonly value: SyncChoice;
  /** An existing item is always saved on the machine its copy came from. */
  readonly editing: boolean;
  readonly onChange: (next: SyncChoice) => void;
}) {
  const gt = useGT();
  const { environments, writable } = library;
  const originLabel = value.origin === null ? "" : labelIn(library, value.origin);
  return (
    <div className="grid gap-2">
      <Label render={<span />}>
        <T>Machines</T>
      </Label>
      <ToggleGroup
        aria-label={gt`Machines`}
        value={[value.kind]}
        onValueChange={([kind]) => {
          if (kind === "machine" || kind === "selected" || kind === "all") {
            onChange({ ...value, kind });
          }
        }}
      >
        <ToggleGroupItem value="machine">
          <T>One machine</T>
        </ToggleGroupItem>
        <ToggleGroupItem value="selected">
          <T>Chosen machines</T>
        </ToggleGroupItem>
        <ToggleGroupItem value="all">
          <T>All machines</T>
        </ToggleGroupItem>
      </ToggleGroup>
      {value.kind === "machine" ? (
        editing || writable.size < 2 ? (
          <p className="text-sm">{originLabel}</p>
        ) : (
          <Select
            value={value.origin}
            onValueChange={(origin) => {
              if (origin !== null) onChange({ ...value, origin, environmentIds: [origin] });
            }}
          >
            <SelectTrigger size="sm" aria-label={gt`Machine`}>
              <SelectValue>{originLabel}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {environments
                .filter(({ environmentId }) => writable.has(environmentId))
                .map(({ environmentId, label }) => (
                  <SelectItem key={environmentId} value={environmentId}>
                    {label}
                  </SelectItem>
                ))}
            </SelectPopup>
          </Select>
        )
      ) : null}
      {value.kind === "selected" ? (
        <div className="grid gap-2">
          {environments.map(({ environmentId, label, connection }) => (
            <label key={environmentId} className="flex items-center gap-2 text-sm">
              <Checkbox
                checked={value.environmentIds.includes(environmentId)}
                disabled={editing && environmentId === value.origin}
                onCheckedChange={(checked) =>
                  onChange({
                    ...value,
                    environmentIds: checked
                      ? [...value.environmentIds, environmentId]
                      : value.environmentIds.filter((id) => id !== environmentId),
                  })
                }
              />
              <span className="min-w-0 truncate">{label}</span>
              {connection.phase === "connected" ? null : (
                <span className="shrink-0 text-xs text-muted-foreground">
                  <T context="a machine that is not connected">Offline</T>
                </span>
              )}
            </label>
          ))}
        </div>
      ) : null}
      <p className="text-xs text-muted-foreground">
        {editing && value.kind !== "all" ? (
          <T>Copies on machines you leave out stay there and stop updating.</T>
        ) : value.kind === "machine" ? null : (
          <T>Machines that are offline catch up when they connect.</T>
        )}
      </p>
    </div>
  );
}

interface FieldControlProps {
  readonly id: string;
  readonly "aria-describedby": string | undefined;
}

/** A labelled field with what is wrong with it, or a hint. `children` puts the props on its input. */
export function LibraryField({
  label,
  hint,
  problem,
  children,
}: {
  readonly label: ReactNode;
  readonly hint?: ReactNode;
  readonly problem?: string | null | undefined;
  readonly children: (control: FieldControlProps) => ReactNode;
}) {
  const id = useId();
  const noteId = `${id}-note`;
  return (
    <div className="grid content-start gap-1.5 text-sm">
      <label htmlFor={id} className="font-medium">
        {label}
      </label>
      {children({ id, "aria-describedby": problem || hint ? noteId : undefined })}
      {problem ? (
        <p id={noteId} role="alert" className="text-xs text-destructive-foreground">
          {problem}
        </p>
      ) : hint ? (
        <p id={noteId} className="text-xs text-muted-foreground">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

/** Picks one of a file format's own values, keeping a saved one this version does not know. */
export function LibraryChoice({
  label,
  value,
  options,
  onChange,
}: {
  readonly label: string;
  readonly value: string;
  readonly options: ReadonlyArray<string>;
  readonly onChange: (value: string) => void;
}) {
  const gt = useGT();
  const labelId = useId();
  const all = value === "" || options.includes(value) ? options : [value, ...options];
  const unset = gt`Not set`;
  return (
    <div className="grid content-start gap-1.5 text-sm">
      <span id={labelId} className="font-medium">
        {label}
      </span>
      <Select value={value} onValueChange={(next) => onChange(next ?? "")}>
        <SelectTrigger aria-labelledby={labelId}>
          <SelectValue>{value === "" ? unset : value}</SelectValue>
        </SelectTrigger>
        <SelectPopup>
          <SelectItem value="">{unset}</SelectItem>
          {all.map((option) => (
            <SelectItem key={option} value={option}>
              {option}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </div>
  );
}
