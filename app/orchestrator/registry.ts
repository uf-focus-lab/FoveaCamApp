// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Camera/stream registry. Centralizes camera ownership BY RESOURCE (one native
// `Camera` per serial, leased via `acquire(serial)`) so consumers never open a camera
// twice or fight over its config. Sessions declare what reads a leased camera on the
// graph. INVARIANT: no camera frames touch the JS event loop (all vision runs in
// worker threads).

import type { Camera } from "core/Aravis";
import type { Role } from "@lib/camera-config";
import { applyStoredConfig, cameraConfigPath, cancelOpens, connectedCameras, forgetIdentity, listCameraInfo, notOpened, openWithin, unidentifiedCameras } from "./camera.js";
import { readGeometry } from "./camera-geometry.js";
import { timeSpan } from "./diagnostics.js";
import { clear, read, write } from "./store-hub.js";
import { keepTriggerLines, restoreTriggerLines, runFree, type TriggerLineSnapshot } from "./camera-trigger.js";
import { keepCameraSettings, restoreCameraSettings, type CameraSettings, type SettingsCamera } from "./camera-settings.js";
import { awaitHardwareClear, rigAllowed } from "./hardware-gate.js";
import { releaseNodes } from "./graph.js";
import { errorLine } from "@lib/util/errors";

interface Shared {
  readonly serial: string;
  camera: Camera;
  refs: number;
  closed: boolean; // native handle released (guards double-release)
}

/** A lease on one shared camera. Drop it with `release()` when done. */
export interface CameraLease {
  /** The shared native handle (property reads/writes act on the real camera). */
  readonly camera: Camera;
  /**
   * Run `mutate` (e.g. a pixel-format change) against the shared handle. Camera
   * frames flow through B's native `camera:<serial>` producer, not the JS loop,
   * so this is just a hook to mutate the shared camera safely; renderers/vision
   * workers read the
   * pipe and tolerate the transient.
   */
  reconfigure(mutate: () => void | Promise<void>): Promise<void>;
  /** Release this lease; the camera is closed when the last lease drops. */
  release(): void;
}

const shared = new Map<string, Shared>();
// Close promises not yet settled, tracked outside `shared` (which `closeShared`
// empties immediately) so `releaseAll` can await a close that started just
// before it was called — otherwise it can return while a native handle is
// still mid-release, and a renderer racing to open the same camera finds it
// still claimed.
const closing = new Set<Promise<void>>();
// Same pending closes keyed by serial: an activation that wants a serial whose
// old handle is still mid-release must wait for that release to settle before
// opening a NEW in-process handle — otherwise the fresh handle races the old
// one's acquisition stop and every config write bounces off TLParamsLocked
// with USB3Vision access-denied.
const closingBySerial = new Map<string, Promise<void>>();
// Discovery (hardware gate → pending close → list → open → register) runs one
// pass at a time, so two acquisitions of one serial never both open it.
let discovery: Promise<unknown> = Promise.resolve();
// Set by `stopOpening` at process end: no camera opens after it.
let closed = false;

function discover<T>(pass: () => Promise<T>): Promise<T> {
  const run = discovery.then(pass);
  discovery = run.catch(() => {});
  return run;
}

/** Await any in-flight close of `serial`'s previous handle. */
async function awaitPendingClose(serial: string): Promise<void> {
  const pending = closingBySerial.get(serial);
  if (pending) await pending;
}

// Free the native camera handle (releasing the per-process device claim).
// Idempotent — safe if a lingering lease also releases later.
function closeShared(s: Shared): Promise<void> {
  if (s.closed) return Promise.resolve();
  s.closed = true;
  if (shared.get(s.serial) === s) shared.delete(s.serial);
  const p = Promise.resolve(s.camera.release());
  // Track until settled: `s` is already out of `shared` by the time this
  // resolves, so a `releaseAll` call that lands *after* this starts but
  // *before* it finishes would otherwise miss it entirely.
  closing.add(p);
  closingBySerial.set(s.serial, p);
  p.finally(() => {
    closing.delete(p);
    if (closingBySerial.get(s.serial) === p) closingBySerial.delete(s.serial);
  });
  return p;
}

/**
 * Force-release every camera the registry holds, awaiting the native handles to
 * close — including ones already mid-close from an earlier, unrelated release
 * (e.g. a lease dropped by a session's idle handler moments ago). Used to hand
 * devices back to a renderer module that still opens cameras directly
 * (non-migrated calibrate-* / manual-control): cameras are exclusive per OS
 * process, so the orchestrator must fully let go before the renderer can claim
 * them, not just have *started* letting go. Open cameras close before a
 * pending discovery pass settles; whatever that pass opened closes after it.
 */
export async function releaseAll(): Promise<void> {
  releaseNodes();
  const closeAll = () => Promise.all([...shared.values()].map(closeShared).concat([...closing]));
  await closeAll();
  await discovery;
  await closeAll();
}

/** Process end: no camera opens from here on, and one being tried is given up. */
export function stopOpening(): void {
  closed = true;
  cancelOpens();
}

/** Process end: refuse every later open, then release everything. */
export function closeRegistry(): Promise<void> {
  stopOpening();
  return releaseAll();
}

/**
 * Retry `attempt` with backoff until it returns a truthy result or the bounded
 * window elapses. Absorbs the renderer→orchestrator camera handoff race: a
 * camera mid-release by the *other* process briefly fails `arv_camera_new`
 * even though it becomes available again within a few seconds (Aravis/Camera
 * exclusivity is per OS process). At session activation, "not
 * available yet" and "not connected" are indistinguishable without waiting,
 * so every camera-owning activation should go through this instead of a
 * single `acquire()` attempt.
 */
export async function retryUntil<T>(
  attempt: () => Promise<T | null>,
  {
    timeoutMs = 5000,
    intervalMs = 500,
    signal,
  }: { timeoutMs?: number; intervalMs?: number; signal?: AbortSignal } = {},
): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (signal?.aborted) return null;
    const result = await attempt();
    if (result) return result;
    if (Date.now() >= deadline || signal?.aborted) return null;
    await new Promise<void>((r) => {
      const timer = setTimeout(done, intervalMs);
      function done(): void {
        clearTimeout(timer);
        signal?.removeEventListener("abort", done);
        r();
      }
      signal?.addEventListener("abort", done);
    });
  }
}

const triggerLinesPath = (serial: string) => ["camera-trigger-lines", serial];

keepTriggerLines({
  remember: (serial, snapshot) => void write(triggerLinesPath(serial), snapshot).catch(() => {}),
  forget: (serial) => void clear(triggerLinesPath(serial)).catch(() => {}),
});

/** Lines a session that died left hardware-triggered, as they were free-running. */
async function restoreStrandedLines(camera: Camera): Promise<void> {
  const snapshot = await read<TriggerLineSnapshot | null>(triggerLinesPath(camera.serial), null).catch(() => null);
  if (!snapshot?.lines) return;
  const failures = restoreTriggerLines(camera, snapshot);
  if (failures.length) console.error(`[registry] ${camera.serial} strobe lines not restored: ${failures.join(", ")}`);
  else await clear(triggerLinesPath(camera.serial)).catch(() => {});
}

const cameraSettingsPath = (serial: string) => ["camera-overridden-settings", serial];

keepCameraSettings({
  remember: (serial, settings) => void write(cameraSettingsPath(serial), settings).catch(() => {}),
  forget: (serial) => void clear(cameraSettingsPath(serial)).catch(() => {}),
});

/** Settings a session that died left overridden, as the camera had them. */
async function restoreStrandedSettings(camera: Camera): Promise<void> {
  const settings = await read<CameraSettings | null>(cameraSettingsPath(camera.serial), null).catch(() => null);
  if (!settings || !Object.keys(settings).length) return;
  const failures = restoreCameraSettings(camera as unknown as SettingsCamera, settings);
  if (failures.length) console.error(`[registry] ${camera.serial} settings not restored: ${failures.join(", ")}`);
  else await clear(cameraSettingsPath(camera.serial)).catch(() => {});
}

/** A handle just released may hold the device locked a moment longer. */
async function whileLocked(write: () => void): Promise<void> {
  for (const until = Date.now() + 3000; ; await new Promise((r) => setTimeout(r, 250)))
    try {
      return write();
    } catch (error) {
      if (Date.now() >= until) throw error;
    }
}

/** Promote a freshly-opened `Camera` into the registry as a new `Shared`
 *  entry (stored config applied). Shared by `acquire()`'s first-lease path
 *  and `acquireMany()`'s bulk-discovery path so both agree on setup. */
async function registerShared(camera: Camera): Promise<Shared> {
  // Unified time: clock calibration is owned by the native hardware-owner
  // THREAD (initial at device init + incremental drift) — NO JS latch driver
  // runs here: two latch drivers interleaving corrupt each other's
  // TimestampLatchValue reads, and the native mutex cannot see a JS-driven
  // executeFeature sequence. The JS registry fills from the owner's pushed
  // metrics (onClockMetrics callback slot).
  const s: Shared = {
    serial: camera.serial,
    camera,
    refs: 0,
    closed: false,
  };
  try {
    await restoreStrandedSettings(camera);
    await restoreStrandedLines(camera);
    await whileLocked(() => runFree(camera));
    await timeSpan("camera.applyStoredConfig", () => applyStoredConfig(camera), {
      serial: camera.serial,
    });
    readGeometry(camera);
  } catch (e) {
    await closeShared(s);
    const why = errorLine(e);
    throw new Error(why.includes(camera.serial) ? why : `Camera ${camera.serial} was not set up: ${why}`, { cause: e });
  }
  shared.set(camera.serial, s);
  return s;
}

/** Why a connected camera was left out of its last open: it could not be put in the state
 *  every app starts from. */
const refusals = new Map<string, string>();

export const openRefusal = (serial: string): string | undefined => refusals.get(serial);

/** Open and register `wanted` serials not yet shared, in one discovery pass. A camera that
 *  does not open (see `openWithin`) or cannot be set up is named in `refusals`; the others open. */
function openMissing(wanted: Set<string>, meta: Record<string, unknown>): Promise<void> {
  return discover(async () => {
    for (const serial of wanted) refusals.delete(serial);
    if (closed || !rigAllowed() || [...wanted].every((serial) => shared.has(serial))) return;
    // Disposable-orchestrator gate: defer opening the exclusive device until
    // main confirms the previous hardware instance released it. No-op once
    // cleared / while the gate is disarmed (unit tests).
    await awaitHardwareClear();
    // Let any mid-release previous handles settle before reopening (see
    // `closingBySerial`) — an in-process reopen doesn't fail like a
    // cross-process one, it "succeeds" onto a still-locked device.
    await Promise.all([...wanted].map(awaitPendingClose));
    const cameras = await timeSpan("camera.enumerate", connectedCameras, meta);
    // Together: one held elsewhere does not keep the others waiting for its retries.
    await Promise.all([...cameras].map(async ([id, { serial }]) => {
      if (closed || !wanted.has(serial) || shared.has(serial)) return;
      try {
        const camera = await timeSpan("camera.open", () => openWithin(id), { serial })
          .catch((error) => { throw new Error(notOpened(serial, error), { cause: error }); });
        if (!closed && camera.serial === serial) return void (await registerShared(camera));
        if (camera.serial !== serial) forgetIdentity(id);
        camera.release();
      } catch (error) {
        refusals.set(serial, errorLine(error));
      }
    }));
  });
}

/**
 * Lease the camera with this serial, opening + applying its stored config on the
 * first lease. Returns `null` if the camera is not connected; throws the reason when it is
 * and cannot be set up.
 */
export async function acquire(serial: string): Promise<CameraLease | null> {
  if (!shared.has(serial)) await openMissing(new Set([serial]), { serial });
  const s = shared.get(serial);
  if (closed) return null;
  if (!s) {
    if (refusals.has(serial)) throw new Error(refusals.get(serial));
    return null;
  }
  s.refs++;

  let released = false;
  const lease: CameraLease = {
    get camera() {
      return s.camera;
    },
    async reconfigure(mutate) {
      // No JS preview loop to pause — mutate the shared
      // handle directly; B's native producer + pipe consumers ride the change.
      await mutate();
    },
    release() {
      if (released) return;
      released = true;
      if (--s.refs > 0) return;
      void closeShared(s);
    },
  };
  return lease;
}

/**
 * Lease every serial in `serials` that's connected, in at most one discovery
 * pass total — vs. calling `acquire()` per serial, which pays its
 * own listing and waits for the open before it. Used by activations that know in advance exactly
 * which cameras they want (e.g. a calibrated L/C/R triple). A serial with no
 * entry in the returned map was not connected, or `openRefusal` names why not.
 */
export async function acquireMany(
  serials: string[],
): Promise<Map<string, CameraLease>> {
  if (serials.some((serial) => !shared.has(serial)))
    await openMissing(new Set(serials), { wanted: serials.length });
  const leased = new Map<string, CameraLease>();
  try {
    for (const serial of serials) {
      if (refusals.has(serial)) continue;
      const lease = await acquire(serial);
      if (lease) leased.set(serial, lease);
    }
  } catch (e) {
    for (const lease of leased.values()) lease.release();
    throw e;
  }
  return leased;
}

/** The connected cameras that have a stored role, by serial; opens none. */
export async function connectedRoles(): Promise<Map<string, Role>> {
  const roleOf = new Map<string, Role>();
  for (const info of await listCameraInfo()) {
    const { role } = await read<{ role?: Role }>(cameraConfigPath(info), {});
    if (role === "L" || role === "C" || role === "R") roleOf.set(info.serial, role);
  }
  return roleOf;
}

/**
 * One pass: read every connected camera's stored role *without opening it*
 * (`cameraConfigPath` only needs vendor/model/serial), lease only
 * the L/C/R matches in one bulk discovery call (`acquireMany`), drop the
 * rest. Returns null (releasing any partial match) unless all three roles
 * are covered. Shared by every session that needs the calibrated triple —
 * wrap with `retryUntil(matchTriple)` at the call site, since a camera
 * just plugged in may not be on the bus yet. A role whose only camera did not open or could
 * not be set up throws its reason.
 */
export async function matchTriple(): Promise<Record<Role, CameraLease> | null> {
  const roleOf = await connectedRoles();
  const leased = await acquireMany([...roleOf.keys()]);
  return tripleOf(roleOf, leased, serial => refusals.get(serial) ?? [], unidentifiedCameras);
}

/** One lease for each role, the first of two cameras with the same one; the others are
 *  released. Without all three, releases every lease and throws the reasons known. */
export function tripleOf<T extends { release(): void }>(
  roleOf: ReadonlyMap<string, Role>,
  leased: ReadonlyMap<string, T>,
  refusal: (serial: string) => string | string[],
  unidentified: () => string[],
): Record<Role, T> | null {
  const matched: Partial<Record<Role, T>> = {};
  for (const [serial, role] of roleOf) {
    const lease = leased.get(serial);
    if (!lease) continue;
    if (!matched[role]) matched[role] = lease;
    else lease.release();
  }
  if (matched.L && matched.C && matched.R)
    return matched as Record<Role, T>;
  for (const l of Object.values(matched)) l?.release();
  const refused = [...roleOf].flatMap(([serial, role]) => (matched[role] ? [] : refusal(serial)));
  refused.push(...unidentified());
  if (refused.length) throw new Error(refused.join(" · "));
  return null;
}
