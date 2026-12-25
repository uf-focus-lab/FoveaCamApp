// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// A solved rig as today's calibration: what differs from the saved one, what may
// be written, and the write.
// spec: docs/spec/application/calibrate-rig.md#apply

import { Undistort, type CameraCalibration } from "core/Vision";
import type { Point2d } from "core/Geometry";
import { extrinsicInner, intrinsicInner } from "@lib/calibration-records";
import { resolveBaseline } from "@lib/calibration-data";
import { getCameraKey } from "@lib/camera-config";
import { useCoordinateConversions } from "@lib/coordinate-conversions";
import { ConnectorError } from "@lib/connector/types";
import { EYES, type Eye } from "@lib/eyes";
import { makeMat } from "@lib/mat";
import { at, FRAME_SIZE } from "@lib/rig-model";
import { gazeAt, kernelEye, toExtrinsicDataset } from "@lib/rig-records";
import { TOLERANCE, type RigSolution } from "@lib/rig-solve";
import type { ScaleSource } from "@lib/target-pattern";
import { fitExtrinsicRegression, type CalibratedTriple } from "@orchestrator/calibration";
import { saveToController, type ControllerResult } from "@orchestrator/controller-calibration";
import { report } from "@orchestrator/diagnostics";
import { saveRecord } from "@orchestrator/record-store";
import { read, update } from "@orchestrator/store-hub";
import type { SteeringFitInput, RigInputs } from "@lib/controller-calibration";
import type { RigApply, RigChange, RigFault } from "./contract";

/** The records are exact here; `throughPivot` is not wired. */
const WORKING_MM = 3000;
const REACH_VOLTS = 150;
const LABEL = "Calibration run";

export interface RigApplication {
  readonly view: RigApply;
  /** Writes what `view` marks: the host store, then the controller. Changes `triple` to match. */
  write(): Promise<RigApply>;
}

/** Quantities the lens and the eyes are written from. */
const RECORD_QUANTITIES = Object.keys(TOLERANCE);

function lensOf(x: Float64Array, widePx: number | null): CameraCalibration {
  const v = (n: string) => x[at(`wide.${n}`)]!, [width, height] = FRAME_SIZE;
  return {
    date: new Date(), sensor_size: { width, height },
    camera_matrix: makeMat(Float64Array.of(v("f"), 0, v("cx"), 0, v("f"), v("cy"), 0, 0, 1), [3, 3]),
    dist_coeffs: makeMat(Float64Array.of(v("k1"), v("k2"), v("p1"), v("p2"), 0), [1, 5]),
    rvecs: [], tvecs: [], ...(widePx !== null && { rms: widePx }),
  } as unknown as CameraCalibration;
}

type Conversions = Pick<CalibratedTriple, "undistort" | "conv">;
/** What eye `e` misses a point 3 m away by when a calibration sends it to a wide pixel, rms over the frame, by the solved model. */
function pointingError(x: Float64Array, truth: Undistort, { undistort, conv }: Conversions, baselineMm: number, e: Eye): number | null {
  if (!undistort) return null;
  const [width, height] = FRAME_SIZE, pixels: Point2d[] = [];
  for (let i = 1; i < 10; i++) for (let j = 1; j < 8; j++) pixels.push({ x: (width * i) / 10, y: (height * j) / 8 });
  const said = undistort.angular(pixels, true), real = truth.angular(pixels, true);
  let sum = 0, count = 0;
  pixels.forEach((_, i) => {
    const [ax, ay] = kernelEye([Math.tan(said[i]!.x), Math.tan(said[i]!.y)], WORKING_MM, baselineMm, e), volts = conv.A2V[e]({ x: ax, y: ay });
    if (!(Math.max(Math.abs(volts.x), Math.abs(volts.y)) <= REACH_VOLTS)) return;
    const [gx, gy] = gazeAt(x, e, [volts.x, volts.y], WORKING_MM);
    sum += (gx / WORKING_MM - Math.tan(real[i]!.x)) ** 2 + (gy / WORKING_MM - Math.tan(real[i]!.y)) ** 2;
    count++;
  });
  return count ? Math.sqrt(sum / count) : null;
}

/** Compares a solve with the calibration `triple` was opened with. */
export async function applicationOf(solution: Pick<RigSolution, "x" | "verdicts" | "derived" | "faults" | "holdout">, scale: ScaleSource, triple: CalibratedTriple): Promise<RigApplication> {
  const { x, verdicts } = solution;
  const held = RECORD_QUANTITIES.filter(name => verdicts[name] !== "pinned"), diverged = solution.faults.includes("solve_diverged");
  const measured = scale === "display" || scale === "board";
  const writes = { records: !diverged && !held.length, baseline: !diverged && measured && verdicts.baseline === "pinned" };
  const solvedBaseline = solution.derived.baseline!.value, baselineMm = writes.baseline ? solvedBaseline : resolveBaseline(triple.baselineMm);

  const lens = lensOf(x, solution.holdout.widePx), undistort = new Undistort(lens);
  const datasets = { L: toExtrinsicDataset(x, "L", { baselineMm, workingMm: WORKING_MM }), R: toExtrinsicDataset(x, "R", { baselineMm, workingMm: WORKING_MM }) };
  const fits = { L: await fitExtrinsicRegression(datasets.L), R: await fitExtrinsicRegression(datasets.R) };
  const { drift_l, drift_r, ...config } = triple.inputs.config, drifts = { L: drift_l, R: drift_r };
  const inputs = { ...triple.inputs, CI: { undistort, date: lens.date, rms: solution.holdout.widePx }, LE: fits.L, RE: fits.R, config: { ...config, drift_l: null, drift_r: null } };
  const conv = useCoordinateConversions(inputs);

  const saved = triple.undistort?.calibration, m = saved?.camera_matrix, d = saved?.dist_coeffs;
  const change = (name: string, from: number | null | undefined, to: number, on: boolean): RigChange => ({ name, from: from ?? null, to, writes: on });
  const lensChanges = ([["f", m?.[0]], ["fy", m?.[4]], ["cx", m?.[2]], ["cy", m?.[5]], ["k1", d?.[0]], ["k2", d?.[1]], ["p1", d?.[2]], ["p2", d?.[3]]] as const)
    .map(([n, from]) => change(`wide.${n}`, from, x[at(`wide.${n === "fy" ? "f" : n}`)]!, writes.records));
  const fault: RigFault | null = diverged ? { code: "solve_diverged", message: "The solve did not converge." }
    : !writes.records && !writes.baseline ? { code: "nothing_pinned", message: "Nothing that could be saved is known well enough." } : null;
  let view: RigApply = {
    fault, held, applied: null,
    changes: [...lensChanges, change("baseline", triple.baselineMm, solvedBaseline, writes.baseline), ...EYES.flatMap(eye => [
      change(`${eye}.zoom`, triple.magnification[eye], fits[eye].magnification ?? 0, writes.records),
      change(`${eye}.drift.x`, drifts[eye]?.x ?? 0, 0, writes.records), change(`${eye}.drift.y`, drifts[eye]?.y ?? 0, 0, writes.records),
      change(`${eye}.pointing`, pointingError(x, undistort, triple, resolveBaseline(triple.baselineMm), eye), pointingError(x, undistort, { undistort, conv }, baselineMm, eye) ?? 0, writes.records),
    ])],
  };

  async function write(): Promise<RigApply> {
    if (view.fault) throw new ConnectorError(view.fault.code, view.fault.message);
    if (view.applied) throw new ConnectorError("already_applied", "This result is already saved.");
    const { leases, configPath } = triple, tripleHash = configPath[1]!, results: ControllerResult[] = [];
    if (writes.records) {
      const bind = (role: "L" | "C" | "R") => ({ cameraKey: getCameraKey(leases[role].camera), tripleHash, role });
      for (const role of EYES) {
        const id = await saveRecord(extrinsicInner(datasets[role]), bind(role), LABEL), fit = fits[role];
        // The stored fits are core Regressions, which carry their expansion.
        results.push({ kind: "steering", role, camera: leases[role].camera.serial, id, fit: fit as unknown as SteeringFitInput, drift: null, magnification: fit.magnification });
      }
      const id = await saveRecord(intrinsicInner({ ...lens }), bind("C"), LABEL);
      results.push({ kind: "camera", role: "C", camera: leases.C.camera.serial, id, calibration: lens });
    }
    await update(configPath, { ...(writes.records && { drift_l: null, drift_r: null }), ...(writes.baseline && { baseline_mm: solvedBaseline }) });
    results.push({ kind: "rig", config: await read<RigInputs>(configPath, {}) });

    if (writes.records) Object.assign(triple, { inputs, conv, undistort, magnification: { L: fits.L.magnification, R: fits.R.magnification } });
    if (writes.baseline) triple.baselineMm = solvedBaseline;
    const applied = await saveToController(results).catch(error => {
      report("calibrate-rig", `Saved locally; controller copy not written: ${(error as Error)?.message ?? error}`, "warning");
      return "local" as const;
    });
    return view = { ...view, applied };
  }
  return { get view() { return view; }, write };
}
