import { RunId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  moveUsageFailoverInstance,
  providerSwitchReasonMessage,
  resolveProviderSwitchBack,
  usageFailoverGroups,
} from "./usageFailover.ts";

const personal = ProviderInstanceId.make("claude_personal");
const work = ProviderInstanceId.make("claude_work");
const names = { from: "Claude Personal", to: "Claude Work" };

describe("provider switch reason", () => {
  it("names the window, share and reset", () => {
    expect(
      mSource(
        providerSwitchReasonMessage(
          { type: "usage", fromInstanceId: personal, windowKind: "session", usedPercent: 91.6 },
          names,
          "14:00",
        ),
      ),
    ).toBe(
      "Switched to Claude Work: Claude Personal was at 92% of its 5-hour limit (resets 14:00).",
    );
    expect(
      mSource(
        providerSwitchReasonMessage({ type: "usage_limit", fromInstanceId: personal }, names, null),
      ),
    ).toBe("Switched to Claude Work after Claude Personal hit its usage limit.");
  });
});

describe("switch back", () => {
  const source = {
    instanceId: personal,
    enabled: true,
    installed: true,
    auth: { status: "authenticated" },
  } as unknown as ServerProvider;
  const selection = { instanceId: work, model: "claude-opus-4-5" };
  const resolve = (
    thread: { modelSelection: typeof selection; activeRunId: RunId | null } | null,
    providers: ReadonlyArray<ServerProvider> = [source],
  ) =>
    resolveProviderSwitchBack({
      fromInstanceId: personal,
      toInstanceId: work,
      thread,
      providers,
    });

  it("keeps the model and returns to the source account", () => {
    expect(resolve({ modelSelection: selection, activeRunId: null })).toEqual({
      selection: { instanceId: personal, model: "claude-opus-4-5" },
      disabled: false,
    });
  });

  it("waits for the active run and a source account that still exists", () => {
    expect(resolve({ modelSelection: selection, activeRunId: RunId.make("run") })?.disabled).toBe(
      true,
    );
    expect(resolve({ modelSelection: selection, activeRunId: null }, [])?.disabled).toBe(true);
  });

  it("is gone once the thread left the target account", () => {
    expect(
      resolve({ modelSelection: { ...selection, instanceId: personal }, activeRunId: null }),
    ).toBeNull();
  });
});

describe("failover order", () => {
  const claude = ProviderDriverKind.make("claudeAgent");
  const spare = ProviderInstanceId.make("claude_spare");
  const provider = (instanceId: ProviderInstanceId) => ({
    instanceId,
    driver: claude,
    enabled: true,
  });

  it("swaps in place and keeps accounts not shown where they are", () => {
    const hidden = ProviderInstanceId.make("claude_signed_out");
    const groups = usageFailoverGroups(
      [provider(personal), provider(work), provider(spare)],
      [hidden, spare],
    );
    const shown = groups[0]?.providers.map((entry) => entry.instanceId) ?? [];
    expect(shown).toEqual([spare, personal, work]);
    expect(moveUsageFailoverInstance(shown, [hidden, spare], personal, -1)).toEqual([
      hidden,
      personal,
      spare,
      work,
    ]);
  });
});
