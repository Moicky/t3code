import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { useEffect } from "react";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { syncableLibrariesAtom } from "../state/agentLibrary";
import { serverEnvironment } from "../state/server";

/** Brings each machine's agents and skills up to date when it connects and after a change. */
export function AgentLibrarySyncHost() {
  const libraries = useAtomValue(syncableLibrariesAtom);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- copies items between servers when a machine connects or its list changes
  useEffect(() => {
    if (libraries.length < 2) return;
    void runAtomCommand(
      appAtomRegistry,
      serverEnvironment.syncAgentLibrary,
      libraries.map(({ environmentId }) => environmentId),
      { reportFailure: false },
    );
  }, [libraries]);

  return null;
}
