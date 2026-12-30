import { useAtomValue } from "@effect/atom-react";
import {
  type HostStorageSummary,
  percentOf,
  summarizeHostStorage,
} from "@t3tools/client-runtime/host-storage";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  HostPressureLevel,
  HostResourcesSnapshot,
} from "@t3tools/contracts/resourceTelemetry";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useGT, plural, part } from "gt-react";
import { use, useId, useState, useSyncExternalStore } from "react";

import { environmentCatalog } from "../../connection/catalog";
import { isPageInView, subscribePageInView } from "../../lib/documentActivity";
import { formatBytes } from "../../lib/formatBytes";
import { cn } from "../../lib/utils";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { environmentHostPressureAtom, environmentPresentations } from "../../state/presentation";
import { useEnvironmentConnected, useEnvironmentLabel } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { HiddenThreadContext } from "./backgroundThread";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { UsageRow, type UsageTone } from "./ThreadDetailsUsage";

const IDLE_HOST_RESOURCES_ATOM = Atom.make(
  AsyncResult.initial<HostResourcesSnapshot, never>(),
).pipe(Atom.withLabel("thread-details:machine-load:idle"));

const MACHINE_LOAD_GRID_CLASS = "grid grid-cols-[auto_minmax(1.5rem,1fr)_auto] gap-x-3 text-xs";

const toneOf = (level: HostPressureLevel | undefined): UsageTone =>
  level === "severe" ? "error" : level === "elevated" ? "warning" : null;

function DiskTooltip({
  storage,
  diskPressure,
  pressureFreeBytes,
}: {
  readonly storage: HostStorageSummary;
  readonly diskPressure: HostPressureLevel | undefined;
  readonly pressureFreeBytes: number | null | undefined;
}) {
  const gt = useGT();
  const primaryFree = formatBytes(storage.primary.freeBytes);
  const primaryTotal = formatBytes(storage.primary.totalBytes);
  const diskCount = storage.disks.length;
  const hasWarning = diskPressure === "severe" || diskPressure === "elevated";
  const warningFreeBytes =
    storage.primarySource === "t3"
      ? pressureFreeBytes != null
        ? Math.min(storage.primary.freeBytes, pressureFreeBytes)
        : storage.primary.freeBytes
      : (pressureFreeBytes ?? null);
  const warningFree = warningFreeBytes === null ? null : formatBytes(warningFreeBytes);
  const singleDiskMatchesGauge =
    diskCount === 1 &&
    (storage.primarySource === "disks" ||
      (storage.disks[0]!.totalBytes === storage.primary.totalBytes &&
        storage.disks[0]!.freeBytes === storage.primary.freeBytes));
  const showDiskBreakdown = diskCount > 1 || (diskCount === 1 && !singleDiskMatchesGauge);

  let summaryHeadline: string;
  let summaryDetail: string;
  if (diskCount > 1 && storage.combined !== null) {
    const totalUsed = formatBytes(storage.combined.usedBytes);
    const totalCapacity = formatBytes(storage.combined.totalBytes);
    const totalFree = formatBytes(storage.combined.freeBytes);
    summaryHeadline = gt`${{ free: totalFree }} free across ${plural(
      { count: diskCount },
      {
        one: part`${{ count: diskCount }} disk`,
        other: part`${{ count: diskCount }} disks`,
      },
    )}`;
    summaryDetail = gt`${{ used: totalUsed }} / ${{ total: totalCapacity }} used (${{ percent: storage.combined.usedPercent }}%)`;
  } else if (singleDiskMatchesGauge) {
    summaryHeadline = gt`${{ free: primaryFree }} free of ${{ total: primaryTotal }}`;
    summaryDetail = gt`${{ percent: storage.primary.usedPercent }}% used · 1 disk · ${{ name: storage.disks[0]!.displayName }}`;
  } else {
    summaryHeadline = gt`${{ free: primaryFree }} free of ${{ total: primaryTotal }}`;
    summaryDetail = gt`${{ percent: storage.primary.usedPercent }}% used`;
  }

  return (
    <>
      {diskPressure === "severe" ? (
        <>
          <span className="text-error-foreground">
            {warningFree !== null
              ? gt`Almost out of disk space · ${{ free: warningFree }} free`
              : gt`Almost out of disk space`}
          </span>
          <span className="text-muted-foreground">
            {gt`Agents fail once the disk is full. Free space or remove unused worktrees.`}
          </span>
        </>
      ) : diskPressure === "elevated" ? (
        <span className="text-warning-foreground">
          {warningFree !== null
            ? gt`Running low on disk space · ${{ free: warningFree }} free`
            : gt`Running low on disk space`}
        </span>
      ) : null}
      <div
        className={
          hasWarning
            ? "mt-1.5 flex flex-col gap-0.5 border-t border-border/60 pt-1.5"
            : "flex flex-col gap-0.5"
        }
      >
        <span className="text-foreground">{summaryHeadline}</span>
        <span className="text-muted-foreground">{summaryDetail}</span>
      </div>
      {showDiskBreakdown ? (
        <div className="mt-1.5 grid grid-cols-[minmax(0,1fr)_auto_auto] items-baseline gap-x-3 gap-y-0.5 border-t border-border/60 pt-1.5 tabular-nums">
          {storage.disks.map((disk) => (
            <div key={disk.mount} className="col-span-3 grid grid-cols-subgrid items-baseline">
              <span className="flex min-w-0 items-baseline gap-1.5">
                <span
                  dir={disk.displayName === disk.mount ? "ltr" : "auto"}
                  className="truncate text-foreground"
                >
                  {disk.displayName}
                </span>
                {disk.isT3Storage ? (
                  <span className="shrink-0 text-3xs text-muted-foreground">T3</span>
                ) : null}
              </span>
              <span className="whitespace-nowrap text-end text-foreground/80">
                {`${formatBytes(disk.usedBytes)} / ${formatBytes(disk.totalBytes)}`}
              </span>
              <span className="whitespace-nowrap text-end text-muted-foreground">
                {`${disk.usedPercent}%`}
              </span>
            </div>
          ))}
        </div>
      ) : null}
    </>
  );
}

/** The machine's current load. `sample` is null until a live one arrives. */
function useMachineLoad(environmentId: EnvironmentId) {
  const hiddenThread = use(HiddenThreadContext);
  const view = useOwnerWindow();
  const inView = useSyncExternalStore(
    (listener) => subscribePageInView(listener, view),
    () => isPageInView(view),
  );
  const pollingActive = !hiddenThread && inView;
  const result = useAtomValue(
    pollingActive
      ? serverEnvironment.liveHostResources({ environmentId, input: {} })
      : IDLE_HOST_RESOURCES_ATOM,
  );
  const connected = useEnvironmentConnected(environmentId);
  // A reconnecting query keeps its last sample, also briefly after it reconnects. Live gauges
  // stay hidden until a sample newer than the one held when the connection dropped arrives.
  const sample = result._tag === "Success" ? result.value : null;
  const [staleSample, setStaleSample] = useState<typeof sample>(null);
  if (!connected && sample !== null && sample !== staleSample) setStaleSample(sample);
  return {
    sample: connected && sample !== staleSample ? sample : null,
    failed: result._tag === "Failure",
  };
}

function MachineLoadRows({
  environmentId,
  snapshot,
  barClassName,
}: {
  readonly environmentId: EnvironmentId;
  readonly snapshot: HostResourcesSnapshot;
  readonly barClassName?: string;
}) {
  const gt = useGT();
  const pressure = useAtomValue(environmentHostPressureAtom, (pressures) =>
    pressures.get(environmentId),
  );
  const usedMemory = snapshot.totalMemoryBytes - snapshot.availableMemoryBytes;
  const storage = summarizeHostStorage(snapshot);
  const cpuTone = toneOf(pressure?.cpu);
  const ioTone = toneOf(pressure?.io);
  const ioDetail = gt`Some tasks are waiting for disk reads or writes.`;
  return (
    <>
      <UsageRow
        label={gt({ context: "machine load row label" })`CPU`}
        fill={snapshot.cpuUtilization === null ? null : percentOf(snapshot.cpuUtilization)}
        tone={cpuTone}
        muted
        barClassName={barClassName}
        value={
          snapshot.cpuUtilization === null
            ? gt`Unavailable`
            : `${percentOf(snapshot.cpuUtilization)}%`
        }
        tooltip={
          <span className="text-foreground">
            {cpuTone === null
              ? gt`${plural(
                  { count: snapshot.cpuCount },
                  {
                    one: part`${{ count: snapshot.cpuCount }} CPU`,
                    other: part`${{ count: snapshot.cpuCount }} CPUs`,
                  },
                )}`
              : gt`Some tasks are waiting for a free CPU.`}
          </span>
        }
      />
      {(snapshot.gpus ?? []).map((gpu, index) => (
        <UsageRow
          // oxlint-disable-next-line react/no-array-index-key -- Identical cards share a name, and their order is stable.
          key={index}
          label={gt({ context: "machine load row label" })`GPU`}
          fill={gpu.utilization === null ? null : percentOf(gpu.utilization)}
          tone={null}
          muted
          barClassName={barClassName}
          value={gpu.utilization === null ? gt`Unavailable` : `${percentOf(gpu.utilization)}%`}
          description={[gpu.name]}
          tooltip={
            <>
              <span className="text-foreground">{gpu.name}</span>
              {gpu.memoryUsedBytes !== undefined && gpu.memoryTotalBytes !== undefined ? (
                <span className="text-muted-foreground">
                  {gt`${{ used: formatBytes(gpu.memoryUsedBytes) }} / ${{ total: formatBytes(gpu.memoryTotalBytes) }} GPU memory used`}
                </span>
              ) : null}
            </>
          }
        />
      ))}
      <UsageRow
        label={gt({ context: "machine load row label" })`Memory`}
        fill={
          snapshot.totalMemoryBytes > 0 ? percentOf(usedMemory / snapshot.totalMemoryBytes) : null
        }
        tone={toneOf(pressure?.memory)}
        muted
        barClassName={barClassName}
        value={`${formatBytes(usedMemory)} / ${formatBytes(snapshot.totalMemoryBytes)}`}
        tooltip={
          <span className="text-foreground">
            {pressure?.memory === undefined || pressure.memory === "none"
              ? gt`${{ available: formatBytes(snapshot.availableMemoryBytes) }} available`
              : gt`Agents keep waiting while the system frees up memory.`}
          </span>
        }
      />
      {storage !== null ? (
        <UsageRow
          label={gt({ context: "machine load row label" })`Disk`}
          fill={storage.primary.usedPercent}
          tone={toneOf(pressure?.disk)}
          muted
          barClassName={barClassName}
          value={`${formatBytes(storage.primary.usedBytes)} / ${formatBytes(storage.primary.totalBytes)}`}
          ariaValue={gt`${{ used: formatBytes(storage.primary.usedBytes) }} of ${{ total: formatBytes(storage.primary.totalBytes) }} used, ${{ free: formatBytes(storage.primary.freeBytes) }} free`}
          tooltip={
            <DiskTooltip
              storage={storage}
              diskPressure={pressure?.disk}
              pressureFreeBytes={pressure?.diskFreeBytes}
            />
          }
        />
      ) : null}
      {ioTone !== null ? (
        <UsageRow
          label={gt({ context: "machine load row label" })`Disk I/O`}
          fill={null}
          tone={ioTone}
          value={
            ioTone === "error"
              ? gt({ context: "disk I/O wait time" })`High wait time`
              : gt({ context: "disk I/O wait time" })`Elevated wait time`
          }
          description={[ioDetail]}
          tooltip={ioDetail}
        />
      ) : null}
    </>
  );
}

/** CPU, GPU, memory and disk on the machine the thread runs on, colored by whether work there stalls. */
export function ThreadDetailsMachineLoad({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const { sample } = useMachineLoad(environmentId);
  if (sample === null) return null;
  return (
    <ThreadDetailsSection
      headingId="thread-details-machine-load-heading"
      title={gt`Machine load`}
      showHeading={false}
      data-thread-details-compact-rows
    >
      <div className={MACHINE_LOAD_GRID_CLASS}>
        <MachineLoadRows environmentId={environmentId} snapshot={sample} />
      </div>
    </ThreadDetailsSection>
  );
}

const MACHINE_COLOR_CLASSES = [
  "bg-green-500 dark:bg-green-300",
  "bg-sky-500 dark:bg-sky-300",
  "bg-yellow-500 dark:bg-yellow-300",
  "bg-violet-500 dark:bg-violet-300",
  "bg-pink-500 dark:bg-pink-300",
  "bg-teal-600 dark:bg-teal-500",
] as const;

function ExternalMachineLoad({
  environmentId,
  colorClassName,
}: {
  readonly environmentId: EnvironmentId;
  readonly colorClassName: string;
}) {
  const gt = useGT();
  const nameId = useId();
  const label = useEnvironmentLabel(environmentId);
  const { sample, failed } = useMachineLoad(environmentId);
  return (
    <div
      role="group"
      aria-labelledby={nameId}
      className="col-span-3 grid grid-cols-subgrid not-first:mt-1.5"
    >
      <div className="col-span-3 flex h-6 min-w-0 items-center gap-2 px-2.5">
        <span aria-hidden className={cn("size-2 shrink-0 rounded-full", colorClassName)} />
        <span id={nameId} dir="auto" className="truncate font-medium text-foreground/80">
          {label}
        </span>
        {sample === null && failed ? (
          <span className="ms-auto shrink-0 text-muted-foreground">{gt`Unavailable`}</span>
        ) : null}
      </div>
      {sample !== null ? (
        <MachineLoadRows
          environmentId={environmentId}
          snapshot={sample}
          barClassName={colorClassName}
        />
      ) : null}
    </div>
  );
}

/** The same gauges for every other connected machine, each in its own color. */
export function ThreadDetailsExternalMachinesLoad({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const machines = [...presentations].filter(
    ([id, { connection }]) => id !== environmentId && connection.phase === "connected",
  );
  if (machines.length === 0) return null;
  // Counts every saved machine, so a color survives disconnects, pinning and switching threads.
  const colorOrder = [...catalog.entries.keys()].sort();
  return (
    <ThreadDetailsSection
      headingId="thread-details-external-machines-load-heading"
      title={gt`External machines load`}
      showHeading={false}
      data-thread-details-compact-rows
    >
      <div className={MACHINE_LOAD_GRID_CLASS}>
        {machines.map(([id]) => (
          <ExternalMachineLoad
            key={id}
            environmentId={id}
            colorClassName={
              MACHINE_COLOR_CLASSES[colorOrder.indexOf(id) % MACHINE_COLOR_CLASSES.length]!
            }
          />
        ))}
      </div>
    </ThreadDetailsSection>
  );
}
