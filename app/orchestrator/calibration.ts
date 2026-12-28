// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Orchestrator-side calibration loader. A setAction-free / Store-free port of
// the renderer `useCalibratedTriple`: matches L/C/R by stored role, loads the
// center intrinsic (→ Undistort) and each fovea's extrinsic dataset (→ V2A/A2V
// regressions + A2H via findPinholeProjection), and the triple config. Returns
// the structural `ConversionInputs` (+ cameras) that `useCoordinateConversions`
// consumes — so the orchestrator control loops reuse the same conversion math.

import { Undistort } from "core/Vision";
import type { CameraCalibration } from "core/Vision";
import Regression, { type RegressionConfig } from "core/Regression";
import type { Camera } from "core/Aravis";
import type { Point2d } from "core/Geometry";
import { getCameraKey, type Role } from "@lib/camera-config";
import { findPinholeProjection } from "@lib/marker";
import {
  useCoordinateConversions,
  type ConversionInputs,
  type CoordinateConversions,
} from "@lib/coordinate-conversions";
import type { ExtrinsicDataset } from "@lib/camera-config";
import {
  EXTRINSIC_STORE,
  INTRINSIC_STORE,
  canonicalize,
  isRecordId,
  resolveActiveDataset,
  resolveActiveIntrinsic,
  stableHash,
  type CalibrationRecord,
} from "@lib/calibration-records";
import {
  MIRROR_DYNAMICS_STORE,
  mirrorBaseline,
  resolveMirrorDynamics,
  type MirrorDynamicsBinding,
  type MirrorDynamicsDecision,
  type MirrorDynamicsProfile,
} from "@lib/mirror-dynamics";
import { Protocol, type FirmwareVersion } from "core/Controller";
import type { Calibration } from "core/Motion";
import type { Controller } from "./controller.js";
import { motionCalibration, plannedMap, type FittedMap, type PlannedMap, type SteeringFit } from "@lib/motion-calibration";
import { resolveBaseline } from "@lib/calibration-data";
import { pointingOf, type PointingDrift } from "@lib/pointing-drift";
import { cameraConfigPath } from "./camera.js";
import { read, list, subscribe, subscribeDirectory, write } from "./store-hub.js";
import { finishCommit } from "@lib/store-commit";
import { activeRecord } from "./record-store.js";
import { report, timeSpan } from "./diagnostics.js";
import { storedCalibrationFor, type StoredConversions } from "./controller-calibration.js";
import type { RecordedRegression } from "./recorder/schema.js";
import { geometryOf } from "./camera-geometry.js";
import { matchTriple, retryUntil, type CameraLease } from "./registry.js";
import type { ServerSession } from "./runtime.js";
import type { Contract } from "@lib/orchestrator/protocol";

function validate(cal?: Partial<CameraCalibration>): cal is CameraCalibration {
  return Boolean(
    cal &&
      cal.sensor_size &&
      cal.camera_matrix &&
      cal.dist_coeffs &&
      cal.rvecs &&
      cal.tvecs,
  );
}

// Exported for calibrate-intrinsic's session — it needs the same
// "read + validate + build Undistort" logic to show a camera's FOV/date in
// its picker list, without duplicating the validation rules. Parameter
// widened to the same `Pick` `cameraConfigPath`/`getCameraKey` already use —
// the picker list only has plain `CameraInfo`s, not opened `Camera` handles.
export async function loadIntrinsic(
  camera: Pick<Camera, "vendor" | "model" | "serial">,
): Promise<{ undistort: Undistort | null; date: Date | null; rms: number | null }> {
  const cal = await loadIntrinsicCalibration(getCameraKey(camera));
  const date = cal.date instanceof Date ? cal.date : null;
  // Additive: absent on calibrations solved before the core returned it, so
  // degrade to null rather than 0 (which would read as "perfect").
  const rms = typeof cal.rms === "number" ? cal.rms : null;
  try {
    if (validate(cal)) return { undistort: new Undistort(cal), date, rms };
  } catch (e) {
    console.warn("[calibration] failed to build undistort:", e);
  }
  return { undistort: null, date, rms };
}

/**
 * Resolve a camera's active intrinsic `CameraCalibration` under the records
 * model (calibration-records-v2, schema v2): the LATEST intrinsic RECORD (by
 * `created`) associated with this camera's key, reconstituted into a full
 * `CameraCalibration` (`inner.calibration` payload + `date` from `outer.created`
 * — the Mats revive through the store codec). Falls back to the LEGACY flat doc
 * (`["calibrate-intrinsic", <cameraKey>]`) for an un-migrated dev store; the
 * v1→v2 migration wraps every legacy doc as a record, so the fallback normally
 * finds nothing. Read-only fallback (never re-written by the load path).
 */
async function loadIntrinsicCalibration(
  cameraKey: string,
): Promise<Partial<CameraCalibration>> {
  const names = (await list(INTRINSIC_STORE)).filter(isRecordId);
  const records = await Promise.all(
    names.map((id) => read<CalibrationRecord | null>([INTRINSIC_STORE, id], null)),
  );
  const valid = records.filter(
    (r): r is CalibrationRecord => !!r && r.inner?.kind === "intrinsic",
  );
  const active = resolveActiveIntrinsic(valid, cameraKey);
  if (active)
    return { ...active.calibration, date: new Date(active.created) } as Partial<CameraCalibration>;
  return read<Partial<CameraCalibration>>(["calibrate-intrinsic", cameraKey], {});
}

/** Minimum extrinsic poses for the cubic fit: the per-axis cubic design matrix
 *  has 10 terms, so fewer than 10 samples is underdetermined — the SVD returns
 *  a minimum-norm solution that
 *  LOOKS plausible while steering garbage. Shared threshold: the extrinsic
 *  wizard gates its FIN step on the same constant. */
export const MIN_EXTRINSIC_SAMPLES = 10;

/** NAMED error for an underdetermined extrinsic fit — consumers' banners can
 *  match on `name` and the message is actionable as-is. */
export class ExtrinsicFitError extends Error {
  override readonly name = "ExtrinsicFitError";
}

/** Throws unless `ds` has the poses the cubic fit needs. */
export function requirePoses(ds: readonly unknown[]): void {
  if (!Array.isArray(ds) || ds.length === 0)
    throw new Error("No extrinsic data for regression");
  if (ds.length < MIN_EXTRINSIC_SAMPLES)
    throw new ExtrinsicFitError(
      `extrinsic dataset has ${ds.length} pose${ds.length === 1 ? "" : "s"}; ` +
        `>= ${MIN_EXTRINSIC_SAMPLES} required for the cubic fit`,
    );
}

// Exported for calibrate-extrinsic's session — its FIN wizard
// step fits a live preview regression from the *in-progress* (not yet
// persisted) dataset, same math as loading a saved one.
export async function fitExtrinsicRegression(
  ds: ExtrinsicDataset,
) {
  requirePoses(ds);
  const keys: (keyof Point2d)[] = ["x", "y"];
  const A: Point2d[] = [];
  const V: Point2d[] = [];
  for (const d of ds) {
    A.push(d.angle);
    V.push(d.voltage);
  }
  const config: RegressionConfig = { ply: [3, 2, 1, 0], log: [], exp: [] };
  const V2A = new Regression<Point2d, Point2d>(keys, keys, config);
  const A2V = new Regression<Point2d, Point2d>(keys, keys, config);
  // `magnification`/`magnification_std` = the measured fovea↔wide optical ratio
  // (the distance-and-size-free marker-quad ratio). `scale`/`scale_std` stay
  // for diagnostics/continuity but no longer feed the magnification.
  const { A2H, scale, scale_std, magnification, magnification_std } =
    await findPinholeProjection(ds);
  return {
    V2A: V2A.fit(V, A),
    A2V: A2V.fit(A, V),
    A2H,
    scale,
    scale_std,
    magnification,
    magnification_std,
  } satisfies ConversionInputs["LE"];
}

/**
 * Resolve a camera's active extrinsic dataset under the calibration-records-v2
 * model: the LATEST record (by `created`) associated with this camera's key
 * (`resolveActiveDataset`). Falls back to the legacy flat doc
 * (`["calibrate-extrinsic", <cameraKey>]`) when no record is bound — the safety
 * net for an un-migrated dev store (the store-migration framework normally moves
 * every legacy doc into a record at main boot). Reading all records per load is
 * cheap (a rig holds a handful).
 */
async function loadExtrinsicDataset(camera: Camera): Promise<ExtrinsicDataset> {
  const cameraKey = getCameraKey(camera);
  const ids = (await list(EXTRINSIC_STORE)).filter(isRecordId);
  const records = await Promise.all(
    ids.map((id) => read<CalibrationRecord | null>([EXTRINSIC_STORE, id], null)),
  );
  const valid = records.filter(
    (r): r is CalibrationRecord => !!r && !!(r as CalibrationRecord).inner,
  );
  const ds = resolveActiveDataset(valid, cameraKey);
  if (ds && ds.length) return ds;
  return read<ExtrinsicDataset>(["calibrate-extrinsic", cameraKey], []);
}

async function loadExtrinsic(camera: Camera) {
  return fitExtrinsicRegression(await loadExtrinsicDataset(camera));
}

// Exported for calibrate-drift's session — it reads/writes
// `drift_l`/`drift_r` on this same document directly (via store-hub, for the
// caching/broadcast behavior), so it needs the path without re-deriving the
// hash independently.
export async function tripleConfigPath(L: Camera, C: Camera, R: Camera): Promise<string[]> {
  const key = await stableHash(
    JSON.stringify({
      L: getCameraKey(L),
      C: getCameraKey(C),
      R: getCameraKey(R),
    }),
  );
  return ["triples", key];
}

type Config = ConversionInputs["config"];
type Cameras = Record<Role, Camera>;

/** The rig's values: as the host keeps them, and as every app uses them. `stored` is what the controller gives. */
export async function configInForce({ L, C, R }: Cameras): Promise<{ host: Config; config: Config; stored: StoredConversions | null }> {
  await finishCommit({ read, write });
  const [host, found] = await Promise.all([read<Config>(await tripleConfigPath(L, C, R), {}), storedFor({ L, C, R })]);
  const stored = found && await asOneSet(found, { L, C, R }, host), config = { ...host, ...stored?.config };
  for (const key of ["drift_l", "drift_r"] as const) config[key] = withLocalRoll(config[key], host[key]);
  return { host, config, stored };
}

/** A lens and the steering solved with it are used together. An incomplete controller set stands while it names
 *  the host's records in force; when it names others, it only fills in what the host does not have. */
async function asOneSet(stored: StoredConversions, cameras: Cameras, host: Config): Promise<StoredConversions> {
  if (stored.LE && stored.RE && stored.CI) return stored;
  const roles = ["L", "C", "R"] as const;
  const own = await Promise.all(roles.map(role => activeRecord(role === "C" ? "intrinsic" : "extrinsic", cameras[role])));
  if (roles.every((role, i) => !own[i] || !stored.from[role] || own[i]!.id === stored.from[role])) return stored;
  const { drift_l, drift_r, ...rig } = stored.config, [L, C, R] = own;
  return {
    ...stored, LE: L ? undefined : stored.LE, RE: R ? undefined : stored.RE, CI: C ? undefined : stored.CI,
    config: { ...rig, ...host, ...(!L && { drift_l }), ...(!R && { drift_r }) },
  };
}

/**
 * Load the calibration + conversions for an already-open L/C/R triple (e.g. one
 * leased from the camera registry). Separated from camera ownership so callers
 * that already hold the handles don't re-enumerate/re-open them.
 */
export async function loadConversions(
  L: Camera,
  C: Camera,
  R: Camera,
) {
  const { config, stored } = await configInForce({ L, C, R });
  const [CI, LE, RE] = await timeSpan("calibration.loadConversions", () =>
    Promise.all([
      stored?.CI ? { undistort: stored.CI.undistort, date: null, rms: null } : loadIntrinsic(C),
      stored?.LE ?? loadExtrinsic(L),
      stored?.RE ?? loadExtrinsic(R),
    ]),
  );
  const rolled = !!config.drift_l?.roll || !!config.drift_r?.roll;
  return { CI, LE, RE, config, ...(rolled && { centers: { L: frameCenter(L), R: frameCenter(R) } }) } satisfies ConversionInputs;
}

/** The controller keeps the pointing angles as 32-bit floats. */
const SAME_ANGLE_RAD = 1e-6;

/** The controller record has no roll: the local config's stands while both name the same pointing. */
export function withLocalRoll<D extends PointingDrift | null | undefined>(drift: D, local: PointingDrift | null | undefined): D {
  if (!drift || !local?.roll || Math.hypot(drift.x - local.x, drift.y - local.y) > SAME_ANGLE_RAD) return drift;
  return { ...drift, roll: local.roll };
}

function frameCenter(camera: Camera) {
  const { width, height } = geometryOf(camera);
  return { x: width / 2, y: height / 2 };
}

/** Valid controller records first: a failed lookup falls back to local
 *  records. */
async function storedFor(cameras: Record<Role, Pick<Camera, "serial">>): Promise<StoredConversions | null> {
  try {
    return await storedCalibrationFor({ L: cameras.L.serial, C: cameras.C.serial, R: cameras.R.serial });
  } catch (error) {
    report("calibration", `Controller calibration unavailable: ${String((error as Error)?.message ?? error)}`, "warning");
    return null;
  }
}

const posFinite = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null;

export type CalibratedTriple = {
  leases: Record<Role, CameraLease>;
  inputs: Awaited<ReturnType<typeof loadConversions>>;
  conv: CoordinateConversions;
  /** Each eye's angles and volts as the planner maps them (`plannedMap`). */
  planned: { L: PlannedMap; R: PlannedMap };
  undistort: Undistort | null;
  /** Calibration-MEASURED fovea↔wide magnification per eye (the marker-quad
   *  ratio from the extrinsic fit — `fitMagnification`), or null
   *  when the extrinsic dataset doesn't support the measurement (legacy fit
   *  with no wide-camera marker quads). Consumers needing a single optical
   *  zoom (e.g. disparity-scope's template match) use this in Auto (zoom 0)
   *  and fall back to their nominal UI zoom on null. */
  magnification: { L: number | null; R: number | null };
  /** The per-triple zoom override (>0), else null — the rig's stored optical
   *  fovea↔wide zoom. Feeds disparity-scope's match magnification under the
   *  order knob > override > measured > 1 (see
   *  `vergence.matchMagnification`); null = no override stored. */
  zoomOverride: number | null;
  /** The per-triple baseline (mm, >0), else null — resolved against the legacy
   *  app-level value + a 200 default by `@lib/calibration-data`'s
   *  `resolveBaseline` at the consumer. */
  baselineMm: number | null;
  /** Mirror settle wait before each trigger-sync exposure, in µs. */
  settleTimeUs: number;
  /** The triple config's store path (`["triples", <hash>]`) — for sessions
   *  that read/write it directly beyond what `conv` bakes in (e.g.
   *  calibrate-drift's `drift_l`/`drift_r`). */
  configPath: string[];
};

/**
 * Lease the calibrated L/C/R triple through the registry (bounded retry) and
 * load its conversions, in the shape every camera-owning control loop needs.
 * Shared by `tracking-single` and `manual-control` sessions so this ~15-line
 * dance (and its retry behavior) lives in exactly one
 * place. Returns null if no complete triple could be leased within the
 * retry window — caller is responsible for publishing `ready: false`.
 */
export async function leaseCalibratedTriple(signal?: AbortSignal): Promise<CalibratedTriple | null> {
  const leases = await timeSpan("calibration.matchTriple", () => retryUntil(matchTriple, { signal }));
  if (!leases) return null;
  return releasedOnThrow(leases, async () => {
    const inputs = await loadConversions(leases.L.camera, leases.C.camera, leases.R.camera);
    const configPath = await tripleConfigPath(leases.L.camera, leases.C.camera, leases.R.camera);
    return { leases, configPath, ...calibrationOf(inputs) };
  });
}

/** Release-on-throw: anything after the acquire can throw — and a
 *  fresh/uncalibrated rig ALWAYS throws in `loadConversions` (no extrinsic
 *  data). Without the unwind all three leases leak until force-release/
 *  restart, wedging every camera-owning module. The throw still propagates
 *  (the caller's `s.fail` keeps its error surface). */
export async function releasedOnThrow<T>(leases: Record<Role, { release(): void }>, load: () => Promise<T>): Promise<T> {
  try {
    return await load();
  } catch (e) {
    for (const lease of Object.values(leases)) lease.release();
    throw e;
  }
}

// The loaded fits are core Regressions, which carry their expansion.
const steeringOf = ({ A2V, V2A }: CalibratedTriple["inputs"]["LE"]): SteeringFit =>
  ({ A2V: A2V as unknown as FittedMap, V2A: V2A as unknown as FittedMap });

function calibrationOf(inputs: CalibratedTriple["inputs"]) {
  const { baseline_mm, zoom_override, settle_time_us } = inputs.config;
  return {
    inputs,
    conv: useCoordinateConversions(inputs),
    planned: { L: plannedMap(steeringOf(inputs.LE), inputs.config.drift_l), R: plannedMap(steeringOf(inputs.RE), inputs.config.drift_r) },
    undistort: inputs.CI.undistort,
    magnification: { L: inputs.LE.magnification ?? null, R: inputs.RE.magnification ?? null },
    zoomOverride: posFinite(zoom_override),
    baselineMm: posFinite(baseline_mm),
    // 0 is meaningful: no hold.
    settleTimeUs: typeof settle_time_us === "number" && Number.isFinite(settle_time_us) && settle_time_us >= 0 ? settle_time_us : 0,
  } satisfies Partial<CalibratedTriple>;
}

/** Loads the calibration in force into a leased triple. */
export async function reloadCalibration(triple: CalibratedTriple): Promise<void> {
  const { L, C, R } = triple.leases;
  Object.assign(triple, calibrationOf(await loadConversions(L.camera, C.camera, R.camera)));
}

const TRIPLE_UNAVAILABLE =
  "Cameras unavailable — held by another app or not connected";

export async function acquireTriple<C extends Contract>(
  s: ServerSession<C>,
  signal?: AbortSignal,
): Promise<CalibratedTriple | null> {
  const triple = await leaseCalibratedTriple(signal);
  if (triple || signal?.aborted) return triple;
  s.telemetry({ ready: false } as any);
  s.fail(TRIPLE_UNAVAILABLE);
  return null;
}

/** The ID of the whole static calibration in force. */
export function mirrorStaticHash({ inputs, baselineMm }: Pick<CalibratedTriple, "inputs" | "baselineMm">) {
  const { LE, RE, CI, config } = inputs;
  const fit = ({ features, targets, expansions, parameters }: typeof LE.A2V | typeof LE.A2H) =>
    ({ features, targets, expansions, parameters });
  const eye = ({ A2V, V2A, A2H, magnification }: typeof LE) =>
    ({ A2V: fit(A2V), V2A: fit(V2A), A2H: fit(A2H), magnification });
  const center = CI.undistort?.calibration;
  const pointing = (drift: PointingDrift | null | undefined) => drift && pointingOf(drift);
  return stableHash(canonicalize({
    L: eye(LE), R: eye(RE), baselineMm, driftL: pointing(config.drift_l), driftR: pointing(config.drift_r),
    sensor: center?.sensor_size, intrinsic: center?.camera_matrix, distortion: center?.dist_coeffs,
  }));
}

/** What a mirror-dynamics profile depends on: each eye's volts to angle. The lens, the drift, the
 *  baseline and the fovea images may be calibrated again without measuring the mirrors again. */
export function mirrorSteeringHash({ inputs }: Pick<CalibratedTriple, "inputs">) {
  const fit = ({ features, targets, expansions, parameters }: typeof inputs.LE.V2A) => ({ features, targets, expansions, parameters });
  return stableHash(canonicalize({ L: fit(inputs.LE.V2A), R: fit(inputs.RE.V2A) }));
}

/** The controller settings a mirror-dynamics profile is bound to. */
export type MirrorSettings = { firmware: FirmwareVersion | null; bias: number; dv: number; lpf: number };

export function mirrorSettings(controller: Pick<Controller, "firmware" | "bias">): MirrorSettings {
  return {
    firmware: controller.firmware,
    bias: controller.bias,
    dv: Protocol.Limits.DIFFERENTIAL_VOLTS,
    lpf: Protocol.Limits.BASELINE_FILTER_HZ,
  };
}

type ProfileStore = {
  read: typeof read;
  subscribe: typeof subscribe;
  subscribeDirectory: typeof subscribeDirectory;
  /** Of the calibration in force now, which may be newer than the triple's. */
  steeringHash(triple: CalibratedTriple): Promise<string>;
};
async function steeringHashInForce({ leases: { L, C, R } }: CalibratedTriple): Promise<string> {
  return mirrorSteeringHash({ inputs: await loadConversions(L.camera, C.camera, R.camera) });
}

/** Pin one mirror model for the run. A replacement can qualify only on a fresh lookup. */
export async function watchMirrorDynamics(
  triple: CalibratedTriple,
  controller: Pick<Controller, "serialNumber">,
  settings: MirrorSettings,
  onInvalidated: () => void,
  store: ProfileStore = { read, subscribe, subscribeDirectory, steeringHash: steeringHashInForce },
): Promise<{ decision: MirrorDynamicsDecision; dispose(): void }> {
  const { firmware, bias, dv, lpf } = settings;
  const rig = {
    controllerSerial: controller.serialNumber,
    cameraSerials: { L: triple.leases.L.camera.serial, R: triple.leases.R.camera.serial },
    firmware: firmware ? [firmware.major, firmware.minor, firmware.patch].join(".") : "",
    staticHash: "", bias, dv, lpf,
  };
  let decision = await resolveMirrorDynamics(rig, null, null, Date.now());
  const listeners: (() => void)[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let invalidated = false;
  function dispose() {
    invalidated = true;
    clearTimeout(timer);
    for (const unsubscribe of listeners.splice(0)) unsubscribe();
  }
  function invalidate() {
    if (invalidated) return;
    invalidated = true;
    if (decision.mode === "qualified") {
      dispose();
      onInvalidated();
    }
  }
  function expireAt(deadline: number) {
    const delay = deadline - Date.now();
    if (delay <= 0) invalidate();
    else timer = setTimeout(() => expireAt(deadline), Math.min(delay, 0x7fffffff));
  }
  if (decision.mode === "inhibited") return { decision, dispose };

  try {
    const activePath = [MIRROR_DYNAMICS_STORE, "active", triple.configPath[1]];
    listeners.push(store.subscribe(activePath, invalidate));
    const binding = await store.read<MirrorDynamicsBinding | null>(activePath, null);
    if (binding && typeof binding.revision === "string" && isRecordId(binding.revision)) {
      const profilePath = [MIRROR_DYNAMICS_STORE, "profiles", binding.revision];
      listeners.push(store.subscribe(profilePath, invalidate));
      listeners.push(store.subscribeDirectory(EXTRINSIC_STORE, invalidate));
      const profile = await store.read<MirrorDynamicsProfile | null>(profilePath, null);
      rig.staticHash = await mirrorSteeringHash(triple);
      let result = await resolveMirrorDynamics(rig, binding, profile, Date.now());
      if (result.mode === "qualified" && !invalidated) {
        // The window leases its static mapping once, even across successive runs.
        if (await store.steeringHash(triple) !== rig.staticHash) result = mirrorBaseline("Steering changed since acquisition");
        else expireAt(result.expiresAtMs);
      }
      decision = invalidated ? mirrorBaseline("Mirror calibration changed during lookup") : result;
    }
  } catch {
    decision = mirrorBaseline("Mirror calibration unavailable");
  }
  if (decision.mode !== "qualified") dispose();
  return { decision, dispose };
}

/** The motion thread's calibration for a calibrated triple: steering fits,
 *  drift, baseline, and the mirror model of a qualified mirror-dynamics
 *  profile, else the nominal mirror. `onInvalidated`
 *  fires when the pinned mirror profile stops qualifying.
 *  @remarks spec: docs/spec/orchestration/controller.md#motion-calibration */
export async function loadMotionCalibration(
  triple: CalibratedTriple,
  controller: Pick<Controller, "serialNumber" | "firmware" | "bias">,
  onInvalidated: () => void = () => {},
): Promise<{ calibration: Calibration; dispose(): void }> {
  const { L, C, R } = triple.leases;
  const { stored } = await configInForce({ L: L.camera, C: C.camera, R: R.camera });
  const watch = stored?.mirror
    ? { decision: mirrorBaseline("Mirror records come from the controller"), dispose() {} }
    : await watchMirrorDynamics(triple, controller, mirrorSettings(controller), onInvalidated);
  const { LE, RE, config } = triple.inputs;
  const calibration = motionCalibration({
    id: await mirrorStaticHash(triple),
    steering: { L: steeringOf(LE), R: steeringOf(RE) },
    drift: { L: config.drift_l, R: config.drift_r },
    baselineMm: resolveBaseline(triple.baselineMm),
    mirror: watch.decision.mode === "qualified" ? watch.decision.profile : null,
    mirrorRecords: stored?.mirror ?? null,
    homographies: { L: homography(LE.A2H), R: homography(RE.A2H) },
  });
  return { calibration, dispose: watch.dispose };
}

function homography(map: unknown): RecordedRegression {
  const { expansions, parameters } = map as RecordedRegression;
  return { expansions, parameters };
}
