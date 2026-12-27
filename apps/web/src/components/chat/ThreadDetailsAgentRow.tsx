import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useGT, useMessages, Var } from "gt-react";
import { BotIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { useQuietThreadShell } from "~/state/entities";
import { useEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
  THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS,
} from "./threadDetailsPanelStyles";

/** Not one of the card's optional items: it is the only way out when the agent is gone. */
export function ThreadDetailsAgentRow({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const m = useMessages();
  const agentName = useQuietThreadShell(threadRef)?.source.agentName;
  const canStop = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const updateMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    label: "thread stop using agent",
    reportFailure: false,
  });
  const [stopping, setStopping] = useState(false);
  if (agentName == null) return null;

  const stop = async () => {
    setStopping(true);
    const result = await updateMetadata({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, agentName: null },
    });
    setStopping(false);
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt`Could not stop using the agent`,
        description: thrownErrorMessage(error, m) ?? String(error),
      }),
    );
  };

  return (
    <div className="px-2 pt-2">
      <div className={cn("flex items-center", THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS, "pe-1")}>
        <BotIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
        <span className={cn("min-w-0 flex-1 truncate", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
          <T>
            Runs as <Var>{agentName}</Var>
          </T>
        </span>
        {canStop ? (
          <SharedTooltipTrigger
            render={
              <ThreadDetailsControl
                size="icon-xs"
                variant="ghost"
                part="icon"
                aria-label={gt`Stop using this agent`}
                disabled={stopping}
                onClick={() => void stop()}
              />
            }
            label={<T>Stop using this agent</T>}
            side="left"
          >
            {stopping ? (
              <Spinner aria-hidden size="xs" />
            ) : (
              <XIcon aria-hidden className="size-3.5" />
            )}
          </SharedTooltipTrigger>
        ) : null}
      </div>
    </div>
  );
}
