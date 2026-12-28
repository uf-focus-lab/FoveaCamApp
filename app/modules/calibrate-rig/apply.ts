// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// A solved rig as today's calibration: what differs from the one in force,
// whether it may replace it, the write, and the way back.
// spec: docs/spec/application/calibrate-rig.md#apply

import { Undistort, type CameraCalibration } from "core/Vision";
import {
  addAssociation, buildDeviceExport, canonicalize, extrinsicInner, intrinsicInner, makeRecord, recordStore, removeAssociations, type CalibrationRecord, type DeviceExportFile, type RecordInner,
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
import { gazePivot, kernelEye, throughPivot, toExtrinsicDataset } from "@lib/rig-records";
import { namedQuantities, TOLERANCE, type RigSight, type RigSolution } from "@lib/rig-solve";
import { commitDocs, finishCommit, type CommitDoc } from "@lib/store-commit";
import type { ScaleSource } from "@lib/target-pattern";
import { configInForce, fitExtrinsicRegression, loadConversions, mirrorSteeringHash, reloadCalibration, type CalibratedTriple } from "@orchestrator/calibration";
import { boundRecordsFor, controllerRecord, PENDING_STORE, storeHubHostCopy } from "@orchestrator/controller-calibration";
import { activeControllerStore, type ControllerStore, recordFromText, recordToText, withWaiting } from "@orchestrator/controller-store";
import { report } from "@orchestrator/diagnostics";
import { activeRecord } from "@orchestrator/record-store";
import { read, write } from "@orchestrator/store-hub";
import type { MirrorDynamicsState, RigApply, RigChange, RigFault, RigSaved, Role } from "./contract";

/** The records are exact here. */
const WORKING_MM = 3000;
const LABEL = "Calibration run";
const ROLES = ["L", "C", "R"] as const;
/** Every quantity with a limit; the baseline has one of its own. */
const JUDGED = Object.keys(TOLERANCE);
/** As well as the attitude of an eye must be known, rad: a smaller difference in pointing is none. */
const SAME_POINTING = TOLERANCE["L.rx"]!;
/** As natural logarithms of depth over the working depth: a factor of 1.5, and a tenth. */
const NEAR = Math.log(1.5), SAME_DEPTH = 0.1;
/** What the last write of a run left, by triple. */
const RUN_STORE = "calibration-runs";
/** What each run replaced, by run. */
const PREVIOUS_STORE = "calibration-previous";

const kindOf = (role: Role) => (role === "C" ? "intrinsic" : "extrinsic");
const cameraOf = (triple: CalibratedTriple, role: Role) => triple.leases[role].camera;
const camerasOf = (triple: CalibratedTriple) => ({ L: cameraOf(triple, "L"), C: cameraOf(triple, "C"), R: cameraOf(triple, "R") });
const serialsOf = (triple: CalibratedTriple) => ({ L: cameraOf(triple, "L").serial, C: cameraOf(triple, "C").serial, R: cameraOf(triple, "R").serial });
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

/** What a run or its Revert wrote last for these cameras. */
interface SavedRun {
  id: string;
  action: RigSaved["action"];
  at: string;
  /** Host records. */
  records: Record<Role, string | null>;
  config: CalibrationSet["config"];
  /** The controller it was for, and what that one gets: records as text. */
  controller: string | null;
  sent: string[];
  /** The Mirror records bound then, which no run writes, and whether they go with the steering since. */
  mirrors: { ids: (string | null)[]; before: MirrorDynamicsState; state: MirrorDynamicsState };
}
const runPath = (triple: CalibratedTriple) => [RUN_STORE, triple.configPath[1]!];
/** A rig export with the controller's records beside it. */
type PreviousDoc = DeviceExportFile & { controller: string[] };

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
  const controller = await controllerRecords(triple, inputs, { L: records.L?.id, C: records.C?.id, R: records.R?.id });
  const { drift_l, drift_r, baseline_mm } = host;
  return { set: { records, config: { drift_l, drift_r, baseline_mm }, controller }, host, config: inputs.config };
}

/** A write made ready: every document of the commit, and what the run document in it says. */
interface Prepared {
  run: SavedRun;
  docs: CommitDoc[];
}
/** `controller`: whose copy it is when none is connected. */
async function prepare(triple: CalibratedTriple, set: CalibrationSet, run: Pick<SavedRun, "id" | "action" | "at" | "mirrors">, controller: string | null,
                       { retired, previous }: { retired?: SavedRun["records"]; previous?: PreviousDoc }): Promise<Prepared> {
  const docs: CommitDoc[] = previous ? [{ path: [PREVIOUS_STORE, run.id], value: previous }] : [];
  for (const role of ROLES) {
    const store = recordStore(kindOf(role)), record = set.records[role], old = retired?.[role], cameraKey = getCameraKey(cameraOf(triple, role));
    const saved = (id: string) => read<CalibrationRecord | null>([store, id], null);
    if (record) {
      const bound = addAssociation((await saved(record.id)) ?? record, { cameraKey, tripleHash: triple.configPath[1]!, role });
      // The newest record is the one in force, though its data was saved before.
      docs.push({ path: [store, record.id], value: { ...bound, outer: { ...bound.outer, created: record.outer.created } } });
    }
    const leaving = old && old !== record?.id ? await saved(old) : null;
    if (leaving) docs.push({ path: [store, leaving.id], value: removeAssociations(leaving, a => a.cameraKey === cameraKey).record });
  }
  const kept = CONFIG.filter(key => set.config[key] !== undefined);
  docs.push({ path: triple.configPath, set: Object.fromEntries(kept.map(key => [key, set.config[key]])), drop: CONFIG.filter(key => !kept.includes(key)) });
  // The controller's records are owed from the same moment on, whatever becomes of this process.
  if (controller) docs.push({ path: [PENDING_STORE, controller], value: withWaiting(await storeHubHostCopy.loadPending(controller), set.controller) });
  const written: SavedRun = {
    ...run, controller, sent: controller ? set.controller.map(recordToText) : [], config: set.config,
    records: { L: set.records.L?.id ?? null, C: set.records.C?.id ?? null, R: set.records.R?.id ?? null },
  };
  return { run: written, docs: [...docs, { path: runPath(triple), value: written }] };
}

/** Completes the host's part if it was cut short, then sends the controller its part, now or once the mirror output is off. */
async function deliver(triple: CalibratedTriple): Promise<void> {
  await finishCommit({ read, write });
  const store = activeControllerStore();
  await store?.resume();
  await store?.flush().catch(error => report("calibrate-rig", `Saved on this computer; the controller did not take it: ${(error as Error)?.message ?? error}`, "warning"));
  await reloadCalibration(triple);
}

/** Whether the write of `id` is stored, or will be with the next load; false when nothing of it was written. */
async function underWay(triple: CalibratedTriple, id: string): Promise<boolean> {
  try {
    await finishCommit({ read, write });
    return (await read<SavedRun | null>(runPath(triple), null))?.id === id;
  } catch {
    return true;
  }
}

/** Sends the controller what waits for it. */
export async function resend(triple: CalibratedTriple): Promise<void> {
  const store = activeControllerStore();
  if (!store?.controller.connected) throw new ConnectorError("no_controller", "The controller is not connected.");
  await store.flush({ replaceNewer: true });
  await reloadCalibration(triple);
}

// ---- the way back ------------------------------------------------------------------

const same = (a: unknown, b: unknown) => canonicalize(a ?? null) === canonicalize(b ?? null);
const NAMES = { L: "left steering", C: "wide lens", R: "right steering" } as const;

/** What is stored otherwise than the run wrote it. */
async function changedSince(triple: CalibratedTriple, run: SavedRun): Promise<string[]> {
  const cameras = camerasOf(triple), records = await each(role => activeRecord(kindOf(role), cameras[role])), { host } = await configInForce(cameras);
  const changed: string[] = ROLES.filter(role => (records[role]?.id ?? null) !== run.records[role]).map(role => NAMES[role]);
  if (!same([host.drift_l, host.drift_r], [run.config.drift_l, run.config.drift_r])) changed.push("drift");
  if (!same(host.baseline_mm, run.config.baseline_mm)) changed.push("baseline");
  const store = activeControllerStore();
  if (run.controller && store) {
    const bound = await boundRecordsFor(serialsOf(triple), store);
    const kept = store.key === run.controller && run.sent.every(text => {
      const { kind, subject } = recordFromText(text)!, slot = slotOf(kind, subject), there = bound?.get(slot);
      const now = store.waiting(slot) ?? (there && ({ ...there.header, payload: there.payload } as RecordInput));
      return !!now && recordToText(now) === text;
    });
    if (!kept) changed.push("controller");
  }
  return changed;
}

type ControllerView = { key: string; controller: { connected: boolean; enabled: boolean } } & Pick<ControllerStore, "waiting" | "lastRefusal">;
/** Where the records that `run` sent are, and why the controller has not taken them. */
export function controllerCopy(run: Pick<SavedRun, "controller" | "sent">, store: ControllerView | null): Pick<RigSaved, "controller" | "refusal"> {
  const local = (code: string, message: string) => ({ controller: "local" as const, refusal: { code, message } });
  if (!run.controller) return local("no_controller", "No controller was connected.");
  if (!store?.controller.connected || store.key !== run.controller) return local("no_controller", "The controller is not connected.");
  const waits = run.sent.some(text => { const { kind, subject } = recordFromText(text)!; return store.waiting(slotOf(kind, subject)); });
  if (!waits) return { controller: "saved", refusal: null };
  return store.lastRefusal && !store.controller.enabled ? local(store.lastRefusal.code, store.lastRefusal.message) : { controller: "pending", refusal: null };
}

/** Changes with everything `savedRunOf` reads from the controller. */
export function controllerMark(): string {
  const store = activeControllerStore();
  if (!store) return "";
  const { revision, pending, validity } = store.snapshot();
  return [store.key, revision, pending, validity.state, store.lastRefusal?.message, store.controller.enabled].join();
}

/** What the newest run wrote for these cameras, and the way back while all of it is still what is stored. */
export async function savedRunOf(triple: CalibratedTriple): Promise<{ readonly view: RigSaved; revert(): Promise<void> } | null> {
  await finishCommit({ read, write });
  const run = await read<SavedRun | null>(runPath(triple), null);
  if (!run?.sent) return null;
  const { action, at, id } = run, mirrorDynamics = await mirrorDynamicsOf(triple);
  async function heldBy(): Promise<RigFault | null> {
    if (action === "reverted") return { code: "nothing_saved", message: "Already reverted." };
    if (run!.controller && !activeControllerStore()?.controller.connected) return { code: "no_controller", message: "The controller is not connected." };
    const changed = await changedSince(triple, run!);
    if (changed.length) return { code: "changed_since", message: `Calibrated or edited since: ${changed.join(", ")}.` };
    return (await read([PREVIOUS_STORE, id], null)) ? null : { code: "nothing_saved", message: "The calibration before the run is not stored." };
  }
  const held = await heldBy();
  return {
    get view() { return { action, at, ...controllerCopy(run, activeControllerStore()), mirrorDynamics, held }; },
    async revert() {
      const fault = await heldBy();
      if (fault) throw new ConnectorError(fault.code, fault.message);
      const previous = await read<PreviousDoc>([PREVIOUS_STORE, id], null as never), ids = await mirrorIds(triple);
      const records = await each(async role => {
        const found = previous.records.find(r => r.role === role);
        return found ? makeRecord(found.inner, { created: found.created, label: found.label, sources: found.sources, associations: [] }) : null;
      });
      const set = { records, config: previous.config as CalibrationSet["config"], controller: previous.controller.map(recordFromText).filter(r => r !== null) };
      // Mirrors measured since the run were measured through its steering.
      const state = !ids.every(Boolean) ? "none" : same(ids, run.mirrors.ids) ? run.mirrors.before : "stale";
      const { docs } = await prepare(triple, set, { id, action: "reverted", at: new Date().toISOString(), mirrors: { ids, before: mirrorDynamics, state } }, run.controller, { retired: run.records });
      await commitDocs({ read, write }, docs);
      await deliver(triple);
    },
  };
}

/** The bound Mirror records of the controller. No run writes them: they stay bound and in use. */
async function mirrorIds(triple: CalibratedTriple): Promise<(string | null)[]> {
  const bound = await boundRecordsFor(serialsOf(triple));
  return EYES.map(eye => bound?.get(slotOf("mirror", eye))?.header.id ?? null);
}

/** Whether the measured mirrors go with the steering in force. */
async function mirrorDynamicsOf(triple: CalibratedTriple): Promise<MirrorDynamicsState> {
  const ids = await mirrorIds(triple);
  if (ids.every(Boolean)) {
    const run = await read<SavedRun | null>(runPath(triple), null);
    return run?.mirrors && same(ids, run.mirrors.ids) ? run.mirrors.state : "current";
  }
  const binding = await read<MirrorDynamicsBinding | null>([MIRROR_DYNAMICS_STORE, "active", triple.configPath[1]!], null);
  if (!binding) return "none";
  const profile = await read<MirrorDynamicsProfile | null>([MIRROR_DYNAMICS_STORE, "profiles", binding.revision], null);
  return profile?.staticHash === await mirrorSteeringHash(triple) ? "current" : "stale";
}

// ---- a solve ---------------------------------------------------------------------------

/** The baseline a run was captured with, as the host keeps it and as the apps use it. */
export type RunBaseline = { host: number | null; inForce: number | null; /** The controller connected then. */ controller: string | null };
export async function baselineOf(triple: CalibratedTriple): Promise<RunBaseline> {
  const { host, config } = await configInForce(camerasOf(triple));
  return { host: host.baseline_mm ?? null, inForce: config.baseline_mm ?? null, controller: activeControllerStore()?.key ?? null };
}

export interface RigApplication {
  readonly view: RigApply;
  /** Writes the whole set, or completes a write that failed underway. Reloads `triple`. */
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

/** The wide direction (tangents) to ask a calibration for so that it points eye `e` at depth z. */
type Aim = (direction: readonly [number, number], z: number, e: Eye) => [number, number];

/** What a calibration misses the held-out pictures of eye `e` by, rad rms; null without any. */
function pointingError(sights: readonly RigSight[], e: Eye, { undistort, conv }: Pick<CalibratedTriple, "undistort" | "conv">, baselineMm: number, aim: Aim = direction => [...direction]): number | null {
  const seen = sights.filter(s => s.eye === e);
  if (!undistort || !seen.length) return null;
  const squares = undistort.angular(seen.map(({ wide: [x, y] }) => ({ x, y })), true).map((direction, i) => {
    const { volts: [x, y], z } = seen[i]!, said = conv.V2A[e]({ x, y }), [ax, ay] = kernelEye(aim([Math.tan(direction.x), Math.tan(direction.y)], z, e), z, baselineMm, e);
    return (said.x - ax) ** 2 + (said.y - ay) ** 2;
  });
  return Math.sqrt(squares.reduce((a, b) => a + b, 0) / squares.length);
}

/** Records are made for one depth. How far off the saved ones are elsewhere is not known, so they are judged
 *  by the pictures of the placements nearest to it, and by none when even those are far. */
function nearWorkingDepth(sights: readonly RigSight[]): RigSight[] {
  const away = ({ z }: RigSight) => Math.abs(Math.log(z / WORKING_MM)), nearest = Math.min(...sights.map(away));
  return nearest > NEAR ? [] : sights.filter(s => away(s) <= nearest + SAME_DEPTH);
}

/** A solved rig as records, and as the apps load them. */
async function calibrationOf(x: Float64Array, baselineMm: number) {
  const lens = lensOf(x), undistort = new Undistort(lens), steering = (e: Eye) => ({ ...extrinsicInner(toExtrinsicDataset(x, e, { baselineMm, workingMm: WORKING_MM })), computed: true as const });
  const L = steering("L"), R = steering("R"), inner: Record<Role, RecordInner> = { L, C: { ...intrinsicInner({ ...lens }), computed: true }, R };
  const [LE, RE] = await Promise.all([fitExtrinsicRegression(L.dataset), fitExtrinsicRegression(R.dataset)]);
  const fitted = { CI: { undistort, date: lens.date, rms: null }, LE, RE }, config = { drift_l: null, drift_r: null, baseline_mm: baselineMm };
  return { inner, fitted, config, undistort, conv: useCoordinateConversions({ ...fitted, config }) };
}

/** Why a solve may not replace the calibration in force: what makes it no result comes first, then what is not known of it. */
export function refusalOf({ faults, held, unjudged, worse }: { faults: RigSolution["faults"]; held: string[]; unjudged: boolean; worse: boolean }): RigFault | null {
  return faults.includes("solve_diverged") ? { code: "solve_diverged", message: "The solve did not converge." }
    : faults.includes("solves_disagree") ? { code: "solves_disagree", message: "Without the pictures kept to judge it, the solve finds another rig." }
    : held.length ? { code: "not_pinned", message: `Not known well enough: ${held.join(", ")}.` }
    : unjudged ? { code: "not_judged", message: `No picture near ${WORKING_MM / 1000} m was left to compare the calibrations by.` }
    : worse ? { code: "worse_than_saved", message: "The calibration in force points better at what the solve did not see." } : null;
}

/** Compares a solve with the calibration `triple` holds. */
export async function applicationOf(solution: Pick<RigSolution, "x" | "verdicts" | "derived" | "faults" | "holdout">, scale: ScaleSource, triple: CalibratedTriple,
                                    baseline: RunBaseline, reverted = false): Promise<RigApplication> {
  const { x, verdicts } = solution, { holdout } = solution, near = nearWorkingDepth(holdout.sights), measured = scale === "display" || scale === "board";
  const held = [...JUDGED, ...(measured ? ["baseline"] : [])].filter(name => verdicts[name] !== "pinned");
  const baselineMm = measured ? solution.derived.baseline!.value : resolveBaseline(baseline.inForce);

  const { inner, fitted, config: noDrift } = await calibrationOf(x, baselineMm), fits = { L: fitted.LE, R: fitted.RE };
  // Every picture judges the solve that did not see it: how far off its records are away from their depth is known.
  const judgedMm = measured ? namedQuantities(holdout.x).baseline! : baselineMm, judged = await calibrationOf(holdout.x, judgedMm);
  const aim: Aim = (direction, z, e) => throughPivot(direction, z, e, { pivot: gazePivot(holdout.x, e), baselineMm: judgedMm, workingMm: WORKING_MM });

  const { drift_l, drift_r } = triple.inputs.config, drifts = { L: drift_l, R: drift_r };
  const misses = Object.fromEntries(EYES.map(eye => [eye, {
    from: pointingError(near, eye, triple, resolveBaseline(triple.baselineMm)), to: pointingError(holdout.sights, eye, judged, judgedMm, aim),
  }])) as Record<Eye, { from: number | null; to: number | null }>;
  const unjudged = !!triple.undistort && EYES.some(eye => misses[eye].from === null || misses[eye].to === null);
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
  let fault = refusalOf({ faults: solution.faults, held, unjudged, worse });
  const mirrorDynamics = await mirrorDynamicsOf(triple);
  /** Set from the first write on, whatever fails afterwards: what it replaces is read once. */
  let sent: Prepared | null = null, written = false;

  /** The set as it will be written, and what it replaces. */
  async function firstWrite(): Promise<Prepared> {
    const now = await baselineOf(triple);
    if (now.host !== baseline.host || now.inForce !== baseline.inForce) fault = { code: "baseline_changed", message: "The stored baseline changed after the run began." };
    if (fault) throw new ConnectorError(fault.code, fault.message);
    const { set: before, host, config } = await setInForce(triple), date = new Date().toISOString();
    const previous: PreviousDoc = {
      ...buildDeviceExport({ ...host }, ROLES.flatMap(role => (before.records[role] ? [withRole(before.records[role], role)] : [])), { now: date, sourceTripleHash: triple.configPath[1] }),
      controller: before.controller.map(recordToText),
    };
    const records = await each(role => makeRecord(inner[role], { created: date, label: LABEL, associations: [] })), ids = { L: records.L.id, C: records.C.id, R: records.R.id };
    const controller = await controllerRecords(triple, { ...fitted, config: { ...config, ...noDrift } }, ids), mirrors = await mirrorIds(triple), were = await mirrorDynamicsOf(triple);
    return prepare(triple, { records, config: noDrift, controller },
      { id: `${date}-${ids.C.slice(0, 8)}`, action: "applied", at: date, mirrors: { ids: mirrors, before: were, state: mirrors.every(Boolean) ? "stale" : "none" } }, activeControllerStore()?.key ?? baseline.controller, { previous });
  }
  return {
    get view() { return { changes, held, fault, mirrorDynamics, saved: written, reverted }; },
    async write() {
      if (written) throw new ConnectorError("already_applied", "This result is already saved.");
      if (!sent) {
        const first = await firstWrite();
        try {
          await commitDocs({ read, write }, first.docs);
        } catch (error) {
          if (await underWay(triple, first.run.id)) sent = first;
          throw error;
        }
        sent = first;
      }
      await deliver(triple);
      written = true;
    },
  };
}

/** A record bound to several rigs names the first one's role in an export. */
const withRole = (record: CalibrationRecord, role: Role): CalibrationRecord => ({ ...record, outer: { ...record.outer, associations: [{ cameraKey: "", role }] } });
