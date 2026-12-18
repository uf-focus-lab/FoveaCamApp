// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Renderer facade for the orchestrator controller session. `Controller.vue`
// wraps it in an app-lifetime singleton and is its sole consumer.

import { toRef } from "vue";
import { useSession } from "./orchestrator/client";
import { controller } from "./orchestrator/contracts";

export function useControllerClient() {
  const session = useSession(controller, "controller");
  const { telemetry } = session;
  return {
    connected: toRef(telemetry, "connected"),
    enabled: toRef(telemetry, "enabled"),
    disarm: toRef(telemetry, "disarm"),
    safeMode: toRef(telemetry, "safeMode"),
    grant: toRef(telemetry, "grant"),
    pending: toRef(telemetry, "pending"),
    vendorId: toRef(session.state, "vendorId"),
    productId: toRef(session.state, "productId"),
    connect: () => session.call("connect", undefined),
    disconnect: () => session.call("disconnect", undefined),
    setBias: (v: number) => session.call("setBias", v),
  };
}
