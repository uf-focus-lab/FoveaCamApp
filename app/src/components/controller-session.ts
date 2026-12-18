// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The window's controller session, shared by the title-bar indicators. A
// detached scope keeps it subscribed for the window's lifetime.

import { computed, effectScope, type ComputedRef } from "vue";
import { useSession, type Session } from "@lib/orchestrator/client";
import { controller, type ControllerContract } from "@lib/orchestrator/contracts";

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
