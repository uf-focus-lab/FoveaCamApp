// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The window's controller session, shared by the title-bar indicators. A
// detached scope keeps it subscribed for the window's lifetime.

import { effectScope } from "vue";
import { useSession, type Session } from "@lib/orchestrator/client";
import { controller, type ControllerContract } from "@lib/orchestrator/contracts";

let session: Session<ControllerContract> | null = null;

export function controllerSession(): Session<ControllerContract> {
  if (!session) effectScope(true).run(() => (session = useSession(controller, "controller")));
  return session!;
}
