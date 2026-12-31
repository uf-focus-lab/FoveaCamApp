// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The window's controller session, shared by the title-bar indicators. A
// detached scope keeps it subscribed for the window's lifetime.

import { computed, effectScope, type ComputedRef } from "vue";
import { orchestratorDown, useSession, type Session } from "@lib/orchestrator/client";
import { statusView, type StatusView } from "@lib/motion-status";
import { controller, type ControllerContract, type ControllerGrant } from "@lib/orchestrator/contracts";

let session: Session<ControllerContract> | null = null;

export function controllerSession(): Session<ControllerContract> {
  if (!session) effectScope(true).run(() => (session = useSession(controller, "controller")));
  return session!;
}

const DIFFERENTIAL_VOLTS_FALLBACK = 170;

/** The largest differential drive voltage per axis (±V), the envelope of every
 *  mirror voltage view. */
export function useMirrorVoltRange(): ComputedRef<number> {
  return computed(() => controllerSession().telemetry.differentialVolts ?? DIFFERENTIAL_VOLTS_FALLBACK);
}

/** Controller records waiting for the drivers to disable; 0 while disconnected. */
export function usePendingWrites(): ComputedRef<number> {
  return computed(() => {
    const t = controllerSession().telemetry;
    return t.connected ? t.store?.pending ?? 0 : 0;
  });
}

/** The granted profile; null while disconnected. */
export function useControllerGrant(): ComputedRef<ControllerGrant | null> {
  return computed(() => {
    const t = controllerSession().telemetry;
    return t.connected ? t.grant : null;
  });
}

/** Why no mirror follows: the controller is connected and its output off. Null while on, switching on or unknown. */
export function useOutputOff(): ComputedRef<StatusView | null> {
  const off = statusView({ kind: "halted" });
  return computed(() => {
    const { connected, enabled, enabling } = controllerSession().telemetry;
    return connected && !enabled && !enabling && orchestratorDown.value === null ? off : null;
  });
}
