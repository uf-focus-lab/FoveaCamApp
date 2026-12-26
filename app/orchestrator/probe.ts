// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Camera-enumeration probe: a small persistent utilityProcess (its own tiny entry, no
// session graph) that loads core, lists the devices every ~2s, and posts the list to main
// for the status-only Welcome window. It opens a camera only once after it is plugged in, to
// read what it is, so it holds no hardware and gates nothing. Main PAUSES it while a hardware app instance is
// alive (Aravis is per-process exclusive) and RESUMES it at Welcome.
// spec: docs/spec/orchestration/orchestrator-runtime.md#probe

import { rigAllowed } from "./hardware-gate.js";
import { getCameraKey } from "@lib/camera-config";
import { allowOpens, cancelOpens, listCameraInfo } from "./camera.js";
import { read } from "./store-hub.js";
import { shouldPostCameras, type ProbeCamera } from "@lib/orchestrator/probe.js";

const INTERVAL_MS = 2000;

let paused = false;
let inFlight = false;
let last: ProbeCamera[] | undefined;

/** Read a saved role for a device without opening it — cheap store-hub read
 *  (vendor/model/serial only). Omitted (undefined) if none is stored. */
async function roleOf(info: { vendor: string; model: string; serial: string }): Promise<string | undefined> {
  try {
    const cfg = await read<{ role?: string }>(["cameras", getCameraKey(info)], {});
    return cfg.role;
  } catch {
    return undefined;
  }
}

/** The connected cameras as plain info, with their roles from the saved config. */
async function enumerate(): Promise<ProbeCamera[]> {
  if (!rigAllowed()) return [];
  return Promise.all((await listCameraInfo()).map(async (info) => ({ ...info, role: await roleOf(info) })));
}

async function tick(): Promise<void> {
  if (paused || inFlight) return;
  inFlight = true;
  try {
    const cameras = await enumerate();
    if (shouldPostCameras(last, cameras)) {
      last = cameras;
      try {
        process.parentPort.postMessage({ type: "probe:cameras", cameras });
      } catch {
        /* parent may be gone */
      }
    }
  } catch (e) {
    console.error("[probe] enumerate failed:", e);
  } finally {
    inFlight = false;
  }
}

process.parentPort.on("message", (e) => {
  const data = e.data as { type?: string } | null;
  if (data?.type === "probe:pause") {
    paused = true;
    last = undefined;
    cancelOpens();
  } else if (data?.type === "probe:resume") {
    paused = false;
    allowOpens();
    void tick(); // enumerate immediately so Welcome updates without a 2s wait
  }
});

// Teardown-hardening: install the native crash tracer as soon as core
// resolves (idempotent; the probe loads core/Aravis on the first tick anyway).
void import("core").then((c) => c.installCrashHandler());

// Fire once at startup, then on the interval.
void tick();
setInterval(() => void tick(), INTERVAL_MS);
