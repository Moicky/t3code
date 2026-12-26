import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ProviderSwitchReason,
  OrchestrationV2Run,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type ServerProvider, isProviderAvailable } from "@t3tools/contracts/server";
import { msg, select, type Msg } from "gt-i18n";

/** A usage failover that moved run `runId` to `toInstanceId`, or null. */
export function resolveProviderSwitch(
  runs: ReadonlyArray<
    Pick<OrchestrationV2Run, "id" | "providerInstanceId" | "providerSwitchReason">
  >,
  runId: RunId | null,
): {
  readonly reason: OrchestrationV2ProviderSwitchReason;
  readonly toInstanceId: ProviderInstanceId;
} | null {
  const run = runId === null ? undefined : runs.find((candidate) => candidate.id === runId);
  return run?.providerSwitchReason === undefined
    ? null
    : { reason: run.providerSwitchReason, toInstanceId: run.providerInstanceId };
}

/** Why usage failover switched accounts, in plain words. `resetsAt` comes formatted. */
export function providerSwitchReasonMessage(
  reason: OrchestrationV2ProviderSwitchReason,
  names: { readonly from: string; readonly to: string },
  resetsAt: string | null,
): string | Msg {
  const { from, to } = names;
  if (reason.type === "usage_limit") {
    return resetsAt === null
      ? msg`Switched to ${{ to }} after ${{ from }} hit its usage limit.`
      : msg`Switched to ${{ to }} after ${{ from }} hit its usage limit (resets ${{ resetsAt }}).`;
  }
  const percent = Math.round(reason.usedPercent);
  const window = reason.windowKind;
  return resetsAt === null
    ? msg`Switched to ${{ to }}: ${{ from }} was at ${{ percent }}% of its ${select({ window }, { session: "5-hour limit", other: "weekly limit" })}.`
    : msg`Switched to ${{ to }}: ${{ from }} was at ${{ percent }}% of its ${select({ window }, { session: "5-hour limit", other: "weekly limit" })} (resets ${{ resetsAt }}).`;
}

/**
 * The thread's selection back on the account failover left, or null once the switch no longer
 * holds. `disabled` while a run is active or the account is gone or unavailable.
 */
export function resolveProviderSwitchBack(input: {
  readonly fromInstanceId: ProviderInstanceId;
  readonly toInstanceId: ProviderInstanceId;
  readonly thread: Pick<OrchestrationV2ThreadShell, "modelSelection" | "activeRunId"> | null;
  readonly providers: ReadonlyArray<ServerProvider>;
}): { readonly selection: ModelSelection; readonly disabled: boolean } | null {
  const { thread } = input;
  if (thread === null || thread.modelSelection.instanceId !== input.toInstanceId) return null;
  const source = input.providers.find((provider) => provider.instanceId === input.fromInstanceId);
  return {
    selection: { ...thread.modelSelection, instanceId: input.fromInstanceId },
    disabled:
      thread.activeRunId !== null ||
      source === undefined ||
      !source.enabled ||
      !source.installed ||
      source.auth.status === "unauthenticated" ||
      !isProviderAvailable(source),
  };
}

/**
 * Enabled accounts usage failover can move between, grouped by driver in failover order: listed
 * ones first, the rest in provider-list order, as the server picks. Only drivers with two or more.
 */
export function usageFailoverGroups<
  P extends Pick<ServerProvider, "instanceId" | "driver" | "enabled">,
>(
  providers: ReadonlyArray<P>,
  instanceOrder: ReadonlyArray<ProviderInstanceId>,
): ReadonlyArray<{ readonly driver: ProviderDriverKind; readonly providers: ReadonlyArray<P> }> {
  const rank = (instanceId: ProviderInstanceId) => {
    const index = instanceOrder.indexOf(instanceId);
    return index === -1 ? instanceOrder.length : index;
  };
  const groups = new Map<ProviderDriverKind, P[]>();
  for (const provider of providers) {
    if (!provider.enabled) continue;
    groups.set(provider.driver, [...(groups.get(provider.driver) ?? []), provider]);
  }
  return [...groups]
    .filter(([, members]) => members.length > 1)
    .map(([driver, members]) => ({
      driver,
      providers: [...members].sort((a, b) => rank(a.instanceId) - rank(b.instanceId)),
    }));
}

/**
 * `instanceOrder` after swapping `instanceId` with its neighbour in `shown` (its group, in
 * failover order). Ids not shown, such as a briefly signed-out account, keep their place.
 */
export function moveUsageFailoverInstance(
  shown: ReadonlyArray<ProviderInstanceId>,
  instanceOrder: ReadonlyArray<ProviderInstanceId>,
  instanceId: ProviderInstanceId,
  offset: -1 | 1,
): ReadonlyArray<ProviderInstanceId> {
  const neighbour = shown[shown.indexOf(instanceId) + offset];
  if (!shown.includes(instanceId) || neighbour === undefined) return instanceOrder;
  // Unlisted ids rank after every listed one, so appending them in shown order changes nothing.
  const order = [...instanceOrder, ...shown.filter((id) => !instanceOrder.includes(id))];
  const from = order.indexOf(instanceId);
  const to = order.indexOf(neighbour);
  [order[from], order[to]] = [neighbour, instanceId];
  return order;
}
