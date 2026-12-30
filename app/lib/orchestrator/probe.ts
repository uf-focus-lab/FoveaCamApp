// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Camera-enumeration probe contract + pure helpers: the probe process, main, and the
// Welcome renderer all share these types + the pure list-diff / status derivation so
// there is one source of truth, unit-testable without Electron or a camera. Renderer-safe
// and Vue-free. (The probe process itself is orchestrator/probe.ts.)
// spec: docs/spec/orchestration/orchestrator-protocol.md#probe-contract

/** One enumerated device, plain data. `role` is filled from saved config when
 *  the probe can read it cheaply (store-hub read); omitted otherwise. */
export type ProbeCamera = {
  vendor: string;
  model: string;
  serial: string;
  role?: string;
};

/** The controller as its port is listed; the serial number files its records. */
export type ProbeController = { found: boolean; serial: string | null };

/** The controller among the listed ports, by the ids an app opens it by. No port is opened. */
export function listedController(
  ports: readonly { vendorId?: string; productId?: string; serialNumber?: string }[],
  { vendorId, productId }: { vendorId: string; productId: string },
): ProbeController {
  const port = ports.find((p) => p.vendorId === vendorId && p.productId === productId);
  return { found: !!port, serial: port?.serialNumber ?? null };
}

/** Stable identity key for a probed camera (serial is the device identity). */
const keyOf = (c: ProbeCamera): string => c.serial;

/** Whether two camera lists differ in identity OR displayed fields — main only
 *  forwards a fresh snapshot to Welcome when this is true, so a 2s enumerate
 *  tick that found nothing new is silent (no needless renderer churn). Order-
 *  independent (enumeration order isn't stable across ticks). */
export function cameraListChanged(a: ProbeCamera[], b: ProbeCamera[]): boolean {
  if (a.length !== b.length) return true;
  const index = new Map(a.map((c) => [keyOf(c), c]));
  for (const c of b) {
    const prev = index.get(keyOf(c));
    if (!prev) return true; // a serial in b that a never had (lengths equal ⇒ also a removal)
    if (prev.vendor !== c.vendor || prev.model !== c.model || prev.role !== c.role)
      return true;
  }
  return false;
}

/** Whether a fresh enumeration must be posted. `undefined` = nothing posted
 *  yet, so the first result goes out even when it is empty. */
export function shouldPostCameras(posted: ProbeCamera[] | undefined, next: ProbeCamera[]): boolean {
  return posted === undefined || cameraListChanged(posted, next);
}

/** The Welcome window's connection status line. Welcome doesn't depend on an
 *  orchestrator; the status reflects the probe. `probing` is false until the
 *  first snapshot arrives. */
export function welcomeStatus(cameras: ProbeCamera[], probing: boolean): string {
  if (!probing) return "looking for cameras…";
  const n = cameras.length;
  if (n === 0) return "no cameras";
  return `connected — ${n} camera${n > 1 ? "s" : ""}`;
}
