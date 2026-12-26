import {
  moveUsageFailoverInstance,
  usageFailoverGroups,
} from "@t3tools/client-runtime/usage-failover";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { useGT } from "gt-react";
import { ArrowDownIcon, ArrowUpIcon } from "lucide-react";

import type { ProviderInstanceEntry } from "../../providerInstances";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Button } from "../ui/button";
import { SettingsRow } from "./settingsLayout";

/**
 * Which account of each provider failover tries first. Only providers with several accounts, and
 * only for a single server: `instanceOrder` replaces the whole list on every server it is sent to.
 */
export function UsageFailoverOrderList(props: {
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
  readonly instanceOrder: ReadonlyArray<ProviderInstanceId>;
  readonly onChange: (instanceOrder: ReadonlyArray<ProviderInstanceId>) => void;
}) {
  const gt = useGT();
  const groups = usageFailoverGroups(
    props.entries.map((entry) => ({ ...entry, driver: entry.driverKind })),
    props.instanceOrder,
  );
  if (groups.length === 0) return null;
  const move = (
    shown: ReadonlyArray<ProviderInstanceId>,
    instanceId: ProviderInstanceId,
    offset: -1 | 1,
  ) => props.onChange(moveUsageFailoverInstance(shown, props.instanceOrder, instanceId, offset));
  return (
    <SettingsRow
      serverScoped
      settingKeys={["usageFailover"]}
      title={gt`Account order`}
      description={gt`Failover tries the accounts at the top first. It never switches to another provider.`}
    >
      <div className="mt-3 flex flex-col gap-3 pb-2">
        {groups.map((group) => {
          const driver = PROVIDER_DISPLAY_NAMES[group.driver] ?? group.driver;
          const shown = group.providers.map((entry) => entry.instanceId);
          return (
            <ol
              key={group.driver}
              aria-label={gt`${{ driver }} accounts, tried first at the top`}
              className="divide-y divide-border/60 rounded-lg border border-border/60"
            >
              {group.providers.map((entry, index) => {
                const name = entry.displayName;
                return (
                  <li key={entry.instanceId} className="flex items-center gap-2 py-1.5 ps-3 pe-1.5">
                    <span className="w-4 text-xs tabular-nums text-muted-foreground">
                      {index + 1}
                    </span>
                    <ProviderInstanceIcon
                      driverKind={entry.driverKind}
                      displayName={name}
                      accentColor={entry.accentColor}
                      acpRegistryAgentId={entry.acpRegistryAgentId}
                      acpRegistryIconUrl={entry.acpRegistryIconUrl}
                      showBadge
                      size="compact"
                    />
                    <span className="min-w-0 flex-1 text-sm leading-5 break-words">{name}</span>
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost-muted"
                      disabled={index === 0}
                      aria-label={gt`Move ${{ name }} up`}
                      onClick={() => move(shown, entry.instanceId, -1)}
                    >
                      <ArrowUpIcon />
                    </Button>
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost-muted"
                      disabled={index === group.providers.length - 1}
                      aria-label={gt`Move ${{ name }} down`}
                      onClick={() => move(shown, entry.instanceId, 1)}
                    >
                      <ArrowDownIcon />
                    </Button>
                  </li>
                );
              })}
            </ol>
          );
        })}
      </div>
    </SettingsRow>
  );
}
