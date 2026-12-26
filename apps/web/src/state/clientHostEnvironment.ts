import {
  connectionRouteKind,
  connectionRoutes,
  type ConnectionRoute,
  type ConnectionTarget,
} from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import { isDesktopLocalConnectionTarget } from "../connection/desktopLocal";
import { isLoopbackHostname } from "../environments/primary/target";
import { environmentPresentations } from "./presentation";
import { hostEnvironmentIdAtom } from "./primaryEnvironment";

/**
 * Whether the environment was paired at a loopback address, which is taken as this computer.
 * A forward the user made by hand looks the same; a saved SSH route rules that out. `local:`
 * backends such as WSL have their own rules.
 */
export function isPairedOverLoopback(routes: ReadonlyArray<ConnectionRoute>): boolean {
  return (
    !routes.some(({ target }) => target._tag === "SshConnectionTarget") &&
    routes.some(
      (route) =>
        route.target._tag === "BearerConnectionTarget" &&
        !isDesktopLocalConnectionTarget(route.target) &&
        connectionRouteKind(route) === "loopback",
    )
  );
}

export function isClientHostEnvironment(
  environmentId: EnvironmentId,
  hostEnvironmentId: string | null,
  target: ConnectionTarget | null,
  isDesktopRenderer: boolean,
  routes: ReadonlyArray<ConnectionRoute> = [],
): boolean {
  if (isDesktopRenderer && environmentId === hostEnvironmentId) return true;
  if (isPairedOverLoopback(routes)) return true;
  if (target?._tag !== "PrimaryConnectionTarget") return false;
  if (isDesktopRenderer) return true;
  try {
    return isLoopbackHostname(new URL(target.httpBaseUrl).hostname);
  } catch {
    return false;
  }
}

export const clientHostEnvironmentAtom = Atom.family((environmentId: EnvironmentId | null) =>
  Atom.make((get) => {
    if (environmentId === null) return false;
    const entry = get(environmentPresentations.presentationAtom(environmentId))?.entry;
    return isClientHostEnvironment(
      environmentId,
      get(hostEnvironmentIdAtom),
      entry?.target ?? null,
      window.desktopBridge !== undefined,
      entry === undefined ? [] : connectionRoutes(entry),
    );
  }),
);

/** Whether the environment runs on the machine this client is on. */
export function useIsClientHostEnvironment(environmentId: EnvironmentId | null): boolean {
  return useAtomValue(clientHostEnvironmentAtom(environmentId));
}
