// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// A solved rig as today's calibration: what differs from the one in force,
// whether it may replace it, the write, and the way back.
// spec: docs/spec/application/calibrate-rig.md#apply

import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Undistort, type CameraCalibration } from "core/Vision";
import {
  addAssociation, buildDeviceExport, extrinsicInner, intrinsicInner, makeRecord, recordStore, removeAssociations, type CalibrationRecord, type DeviceExportFile, type RecordInner,
} from "@lib/calibration-records";
import { slotOf, type RecordInput } from "@lib/calibration-codec";
import { resolveBaseline } from "@lib/calibration-data";
import { getCameraKey } from "@lib/camera-config";
import { ConnectorError } from "@lib/connector/types";
import type { SteeringFitInput } from "@lib/controller-calibration";
import { useCoordinateConversions } from "@lib/coordinate-conversions";
import { EYES, type Eye } from "@lib/eyes";
import { makeMat } from "@lib/mat";
import { MIRROR_DYNAMICS_STORE, type MirrorDynamicsBinding, type MirrorDynamicsProfile } from "@lib/mirror-dynamics";
import { at, FRAME_SIZE } from "@lib/rig-model";
import { kernelEye, toExtrinsicDataset } from "@lib/rig-records";
import { TOLERANCE, type RigSight, type RigSolution } from "@lib/rig-solve";
import { commitDocs, type CommitDoc } from "@lib/store-commit";
import { replacer, reviver } from "@lib/store-codec";
import type { ScaleSource } from "@lib/target-pattern";
import { configInForce, fitExtrinsicRegression, loadConversions, mirrorSteeringHash, reloadCalibration, type CalibratedTriple } from "@orchestrator/calibration";
import { boundRecordsFor, controllerRecord, storeOnController } from "@orchestrator/controller-calibration";
import { activeControllerStore, recordFromText, recordToText } from "@orchestrator/controller-store";
import { report } from "@orchestrator/diagnostics";
import { activeRecord } from "@orchestrator/record-store";
import { read, write } from "@orchestrator/store-hub";
import type { RigApply, RigChange, RigFault, RigSaved, MirrorDynamicsState, Role } from "./contract";

/** The records are exact here; `throughPivot` is not wired. */
const WORKING_MM = 3000;
const LABEL = "Calibration run";
const ROLES = ["L", "C", "R"] as const;
/** Every quantity with a limit; the baseline has one of its own. */
const JUDGED = Object.keys(TOLERANCE);
/** As well as the attitude of an eye must be known, rad: a smaller difference in pointing is none. */
const SAME_POINTING = TOLERANCE["L.rx"]!;
export const PREVIOUS_FILE = "previous-calibration.json";
const RUN_STORE = "calibration-runs";

const kindOf = (role: Role) => (role === "C" ? "intrinsic" : "extrinsic");
const cameraOf = (triple: CalibratedTriple, role: Role) => triple.leases[role].camera;
const camerasOf = (triple: CalibratedTriple) => ({ L: cameraOf(triple, "L"), C: cameraOf(triple, "C"), R: cameraOf(triple, "R") });
const each = async <T>(of: (role: Role) => Promise<T>) => {
  const [L, C, R] = await Promise.all(ROLES.map(of));
  return { L: L!, C: C!, R: R! };
};

// ---- one calibration, as it is written ------------------------------------------

const CONFIG = ["drift_l", "drift_r", "baseline_mm"] as const;
type Config = CalibratedTriple["inputs"]["config"];
interface CalibrationSet {
  records: Record<Role, CalibrationRecord | null>;
  config: Pick<Config, (typeof CONFIG)[number]>;
  controller: RecordInput[];
}

/** The newest set a run or its Revert wrote for these cameras. */
interface SavedRun {
  action: RigSaved["action"];
  at: string;
  /** Host records. */
  records: Partial<Record<Role, string>>;
  /** ID of the Steering L record sent to the controller. */
  steering: string;
  /** The file Revert writes back. */
  previous: string;
  /** The controller had Mirror records before the run. */
  mirrors: boolean;
}
const runPath = (triple: CalibratedTriple) => [RUN_STORE, triple.configPath[1]!];

async function controllerRecords(triple: CalibratedTriple, inputs: Pick<CalibratedTriple["inputs"], "LE" | "RE" | "CI" | "config">, ids: Partial<Record<Role, string>>): Promise<RecordInput[]> {
  const { config, CI } = inputs, serial = (role: Role) => cameraOf(triple, role).serial;
  return Promise.all([
    ...EYES.map(role => {
      const fit = role === "L" ? inputs.LE : inputs.RE;
      // The fits are core Regressions or stored ones; both carry their expansion.
      return controllerRecord({ kind: "steering", role, camera: serial(role), id: ids[role], fit: fit as unknown as SteeringFitInput, drift: role === "L" ? config.drift_l : config.drift_r, magnification: fit.magnification });
    }),
    controllerRecord({ kind: "camera", role: "C", camera: serial("C"), id: ids.C, calibration: CI.undistort!.calibration }),
    controllerRecord({ kind: "rig", config }),
  ]);
}

/** What every app uses now, whether the host or the controller gives it. */
async function setInForce(triple: CalibratedTriple): Promise<{ set: CalibrationSet; host: object; config: Config }> {
  const cameras = camerasOf(triple), { host } = await configInForce(cameras), inputs = await loadConversions(cameras.L, cameras.C, cameras.R);
  const records = await each(role => activeRecord(kindOf(role), cameras[role]));
  const bound = await boundRecordsFor({ L: cameras.L.serial, C: cameras.C.serial, R: cameras.R.serial });
  const used = await controllerRecords(triple, inputs, { L: records.L?.id, C: records.C?.id, R: records.R?.id }), core = new Set(used.map(r => slotOf(r.kind, r.subject)));
  const others = [...(bound ?? [])].filter(([slot]) => !core.has(slot)).map(([, { header, payload }]) => ({ ...header, payload }) as RecordInput);
  const { drift_l, drift_r, baseline_mm } = host;
  return { set: { records, config: { drift_l, drift_r, baseline_mm }, controller: [...used, ...others] }, host, config: inputs.config };
}

/** The host's part, all or nothing; then the controller's, now or once the mirror output is off. */
async function writeSet(triple: CalibratedTriple, set: CalibrationSet, run: SavedRun, retired: SavedRun["records"] = {}): Promise<void> {
  const docs: CommitDoc[] = [];
  for (const role of ROLES) {
    const store = recordStore(kindOf(role)), record = set.records[role], old = retired[role], cameraKey = getCameraKey(cameraOf(triple, role));
    const saved = (id: string) => read<CalibrationRecord | null>([store, id], null);
    if (record) {
      const bound = addAssociation((await saved(record.id)) ?? record, { cameraKey, tripleHash: triple.configPath[1]!, role });
      // The newest record is the one in force, though its data was saved before.
      docs.push({ path: [store, record.id], value: { ...bound, outer: { ...bound.outer, created: record.outer.created } } });
    }
    const leaving = old && old !== record?.id ? await saved(old) : null;
    if (leaving) docs.push({ path: [store, leaving.id], value: removeAssociations(leaving, a => a.cameraKey === cameraKey).record });
  }
  const config = { ...await read<Record<string, unknown>>(triple.configPath, {}) };
  for (const key of CONFIG) if (set.config[key] === undefined) delete config[key]; else config[key] = set.config[key];
  await commitDocs({ read, write }, [...docs, { path: triple.configPath, value: config }, { path: runPath(triple), value: run }]);
  await toController(set.controller);
  await reloadCalibration(triple);
}

const toController = (records: RecordInput[]) => storeOnController(records).catch(error =>
  report("calibrate-rig", `Saved on this computer; the controller did not take it: ${(error as Error)?.message ?? error}`, "warning"));

// ---- the way back ------------------------------------------------------------------

/** A device export with the controller's records beside it. */
type PreviousFile = DeviceExportFile & { controller: string[] };
const steeringOf = (records: RecordInput[]) => records.find(r => r.kind === "steering" && r.subject === "L")?.id ?? "";
const steeringSlot = slotOf("steering", "L");

function controllerCopy(steering: string): RigSaved["controller"] {
  const store = activeControllerStore();
  if (store?.waiting(steeringSlot) === steering) return "pending";
  return store?.validRecords()?.get(steeringSlot)?.header.id === steering ? "saved" : "local";
}

/** The newest run's set while it is still the one in force; null otherwise. */
export async function savedRunOf(triple: CalibratedTriple): Promise<{ readonly view: RigSaved; revert(): Promise<void> } | null> {
  const run = await read<SavedRun | null>(runPath(triple), null);
  if (!run || (await activeRecord("extrinsic", cameraOf(triple, "L")))?.id !== run.records.L) return null;
  const { action, at, steering, previous } = run, mirrorDynamics = await mirrorDynamicsOf(triple, run.mirrors);
  const view = () => {
    const controller = controllerCopy(steering);
    return { action, at, controller, mirrorDynamics, revertable: (action === "applied" || controller === "local") && existsSync(previous) };
  };
  return {
    get view() { return view(); },
    async revert() {
      if (!view().revertable) throw new ConnectorError("nothing_saved", "There is no earlier calibration to go back to.");
      const file = JSON.parse(await readFile(previous, "utf8"), reviver) as PreviousFile, controller = file.controller.map(recordFromText).filter(r => r !== null);
      const records = await each(async role => {
        const found = file.records.find(r => r.role === role);
        return found ? makeRecord(found.inner, { created: found.created, label: found.label, sources: found.sources, associations: [] }) : null;
      });
      await writeSet(triple, { records, config: file.config as CalibrationSet["config"], controller },
        { ...run, action: "reverted", at: new Date().toISOString(), records: { L: records.L?.id, C: records.C?.id, R: records.R?.id }, steering: steeringOf(controller) }, run.records);
    },
  };
}

/** Whether the measured mirrors still go with the steering. */
async function mirrorDynamicsOf(triple: CalibratedTriple, had: boolean): Promise<MirrorDynamicsState> {
  const bound = await boundRecordsFor({ L: cameraOf(triple, "L").serial, C: cameraOf(triple, "C").serial, R: cameraOf(triple, "R").serial });
  if (EYES.every(eye => bound?.has(slotOf("mirror", eye)))) return "current";
  const binding = await read<MirrorDynamicsBinding | null>([MIRROR_DYNAMICS_STORE, "active", triple.configPath[1]!], null);
  if (!binding) return had ? "stale" : "none";
  const profile = await read<MirrorDynamicsProfile | null>([MIRROR_DYNAMICS_STORE, "profiles", binding.revision], null);
  return profile?.staticHash === await mirrorSteeringHash(triple) ? "current" : "stale";
}

// ---- a solve ---------------------------------------------------------------------------

/** The baseline a run was captured with, as the host keeps it and as the apps use it. */
export type RunBaseline = { host: number | null; inForce: number | null };
export async function baselineOf(triple: CalibratedTriple): Promise<RunBaseline> {
  const { host, config } = await configInForce(camerasOf(triple));
  return { host: host.baseline_mm ?? null, inForce: config.baseline_mm ?? null };
}

export interface RigApplication {
  readonly view: RigApply;
  /** Writes the whole set, or only sends it to the controller again when that failed. Reloads `triple`. */
  write(): Promise<void>;
}

function lensOf(x: Float64Array): CameraCalibration {
  const v = (n: string) => x[at(`wide.${n}`)]!, [width, height] = FRAME_SIZE;
  return {
    date: new Date(), sensor_size: { width, height },
    camera_matrix: makeMat(Float64Array.of(v("f"), 0, v("cx"), 0, v("f"), v("cy"), 0, 0, 1), [3, 3]),
    dist_coeffs: makeMat(Float64Array.of(v("k1"), v("k2"), v("p1"), v("p2"), 0), [1, 5]),
    // No views and no reprojection error: those belong to a solve of the lens alone.
    rvecs: [], tvecs: [],
  } as unknown as CameraCalibration;
}

/** What a calibration misses the held-out pictures of eye `e` by, rad rms; null without any. */
function pointingError(sights: readonly RigSight[], e: Eye, { undistort, conv }: Pick<CalibratedTriple, "undistort" | "conv">, baselineMm: number): number | null {
  const seen = sights.filter(s => s.eye === e);
  if (!undistort || !seen.length) return null;
  const squares = undistort.angular(seen.map(({ wide: [x, y] }) => ({ x, y })), true).map((direction, i) => {
    const { volts: [x, y], z } = seen[i]!, said = conv.V2A[e]({ x, y }), [ax, ay] = kernelEye([Math.tan(direction.x), Math.tan(direction.y)], z, baselineMm, e);
    return (said.x - ax) ** 2 + (said.y - ay) ** 2;
  });
  return Math.sqrt(squares.reduce((a, b) => a + b, 0) / squares.length);
}

/** Those of the placement nearest the working depth: records are only meant for one, so elsewhere they would be judged by how far off it is. */
function nearWorkingDepth(sights: readonly RigSight[]): RigSight[] {
  const away = ({ z }: RigSight) => Math.abs(Math.log(z / WORKING_MM)), nearest = sights.reduce<RigSight | null>((best, s) => (best && away(best) <= away(s) ? best : s), null);
  return sights.filter(s => s.placement === nearest?.placement);
}

/** Compares a solve with the calibration `triple` holds. `folder` is where the run's evidence is. */
export async function applicationOf(solution: Pick<RigSolution, "x" | "verdicts" | "derived" | "faults" | "holdout">, scale: ScaleSource, triple: CalibratedTriple,
                                    { baseline, folder }: { baseline: RunBaseline; folder: string }): Promise<RigApplication> {
  const { x, verdicts } = solution, sights = nearWorkingDepth(solution.holdout.sights), measured = scale === "display" || scale === "board";
  const held = [...JUDGED, ...(measured ? ["baseline"] : [])].filter(name => verdicts[name] !== "pinned");
  const baselineMm = measured ? solution.derived.baseline!.value : resolveBaseline(baseline.inForce);

  const lens = lensOf(x), undistort = new Undistort(lens);
  const inner: Record<Role, RecordInner> = {
    L: { ...extrinsicInner(toExtrinsicDataset(x, "L", { baselineMm, workingMm: WORKING_MM })), computed: true },
    C: { ...intrinsicInner({ ...lens }), computed: true },
    R: { ...extrinsicInner(toExtrinsicDataset(x, "R", { baselineMm, workingMm: WORKING_MM })), computed: true },
  };
  const fitOf = (e: Eye) => fitExtrinsicRegression((inner[e] as ReturnType<typeof extrinsicInner>).dataset), [LE, RE] = await Promise.all([fitOf("L"), fitOf("R")]), fits = { L: LE, R: RE };
  const fitted = { CI: { undistort, date: lens.date, rms: null }, LE, RE }, noDrift = { drift_l: null, drift_r: null, baseline_mm: baselineMm };
  const solved = { undistort, conv: useCoordinateConversions({ ...fitted, config: noDrift }) };

  const { drift_l, drift_r } = triple.inputs.config, drifts = { L: drift_l, R: drift_r };
  const misses = Object.fromEntries(EYES.map(eye => [eye, { from: pointingError(sights, eye, triple, resolveBaseline(triple.baselineMm)), to: pointingError(sights, eye, solved, baselineMm) }])) as Record<Eye, { from: number | null; to: number | null }>;
  const worse = EYES.some(eye => (misses[eye].to ?? 0) > (misses[eye].from ?? Infinity) + SAME_POINTING);
  const saved = triple.undistort?.calibration, m = saved?.camera_matrix, d = saved?.dist_coeffs;
  const change = (name: string, from: number | null | undefined, to: number | null): RigChange => ({ name, from: from ?? null, to });
  const changes = [
    ...([["f", m?.[0]], ["cx", m?.[2]], ["cy", m?.[5]], ["k1", d?.[0]], ["k2", d?.[1]], ["p1", d?.[2]], ["p2", d?.[3]]] as const)
      .map(([n, from]) => change(`wide.${n}`, from, x[at(`wide.${n}`)]!)),
    change("baseline", measured ? triple.baselineMm : baselineMm, baselineMm),
    ...EYES.flatMap(eye => [
      change(`${eye}.zoom`, triple.magnification[eye], fits[eye].magnification ?? null),
      ...(["x", "y", "roll"] as const).map(n => change(`${eye}.drift.${n}`, drifts[eye]?.[n] ?? 0, 0)),
      change(`${eye}.pointing`, misses[eye].from, misses[eye].to),
    ]),
  ];
  let fault: RigFault | null = solution.faults.includes("solve_diverged") ? { code: "solve_diverged", message: "The solve did not converge." }
    : held.length ? { code: "not_pinned", message: `Not known well enough: ${held.join(", ")}.` }
    : worse ? { code: "worse_than_saved", message: "The calibration in force points better at the poses the solve did not see." } : null;
  const mirrorDynamics = await mirrorDynamicsOf(triple, false);
  let sent: RecordInput[] | null = null;

  async function writeWhole(): Promise<void> {
    const now = await baselineOf(triple);
    if (now.host !== baseline.host || now.inForce !== baseline.inForce) fault = { code: "baseline_changed", message: "The stored baseline changed after the run began." };
    if (fault) throw new ConnectorError(fault.code, fault.message);
    const { set: before, host, config } = await setInForce(triple), date = new Date().toISOString(), previous = join(folder, PREVIOUS_FILE);
    const file: PreviousFile = {
      ...buildDeviceExport({ ...host }, ROLES.flatMap(role => (before.records[role] ? [withRole(before.records[role], role)] : [])), { now: date, sourceTripleHash: triple.configPath[1] }),
      controller: before.controller.map(recordToText),
    };
    await writeFile(previous, JSON.stringify(file, replacer));
    const records = await each(role => makeRecord(inner[role], { created: date, label: LABEL, associations: [] })), ids = { L: records.L.id, C: records.C.id, R: records.R.id };
    const controller = await controllerRecords(triple, { ...fitted, config: { ...config, ...noDrift } }, ids);
    await writeSet(triple, { records, config: noDrift, controller },
      { action: "applied", at: date, records: ids, steering: ids.L, previous, mirrors: before.controller.some(r => r.kind === "mirror") });
    sent = controller;
  }
  return {
    get view() { return { changes, held, fault, mirrorDynamics, saved: !!sent }; },
    async write() {
      if (!sent) return writeWhole();
      if (controllerCopy(steeringOf(sent)) !== "local") throw new ConnectorError("already_applied", "This result is already saved.");
      await toController(sent);
      await reloadCalibration(triple);
    },
  };
}

/** A record bound to several rigs names the first one's role in an export. */
const withRole = (record: CalibrationRecord, role: Role): CalibrationRecord => ({ ...record, outer: { ...record.outer, associations: [{ cameraKey: "", role }] } });
