// Apply of a calibration run, against a store in a temporary folder and a
// controller that only records what it is sent: what it writes, what it leaves,
// and that the loaders read back a rig that points where the solve says.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Undistort } from "core/Vision";
import { useCoordinateConversions } from "@lib/coordinate-conversions";
import { makeMat } from "@lib/mat";
import { parameterNames, targetAt } from "@lib/rig-model";
import { toExtrinsicDataset, toRecords } from "@lib/rig-records";
import { namedQuantities, TOLERANCE, type RigFaultCode, type RigVerdict } from "@lib/rig-solve";
import type { ScaleSource } from "@lib/target-pattern";
import type { CalibratedTriple } from "@orchestrator/calibration";

const sent = vi.hoisted(() => ({ save: vi.fn(async (_results: Record<string, unknown>[]) => "saved" as const) }));
vi.mock("@orchestrator/controller-calibration", async (orig) => ({ ...(await orig<object>()), saveToController: sent.save }));

import { fitExtrinsicRegression, loadConversions, tripleConfigPath } from "@orchestrator/calibration";
import { update } from "@orchestrator/store-hub";
import { applicationOf } from "@modules/calibrate-rig/apply";

const { oracle } = JSON.parse(readFileSync(new URL("./fixtures/rig-solve.json", import.meta.url), "utf8")).cases[0] as { oracle: { x: number[] } };
const TRUE = Float64Array.from(oracle.x), names = parameterNames((TRUE.length - targetAt(0)) / 6), QUANTITIES = [...Object.keys(TOLERANCE), "baseline"];

let folder = "", previous: string | undefined;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "calibrate-rig-apply-"));
  previous = process.env.FOVEA_DATA_PATH;
  process.env.FOVEA_DATA_PATH = folder;
  sent.save.mockClear();
});
afterEach(() => {
  if (previous === undefined) delete process.env.FOVEA_DATA_PATH;
  else process.env.FOVEA_DATA_PATH = previous;
  rmSync(folder, { recursive: true });
});
const stored = (kind: string) => existsSync(join(folder, "store", kind)) ? readdirSync(join(folder, "store", kind)) : [];

const camera = (serial: string) => ({ vendor: "V", model: "M", serial, getFeatureInt: (n: string) => (n === "Width" ? 1440 : 1080) });
/** A triple whose saved calibration has the lens and the eyes a little wrong. */
async function savedTriple(serials = "abc"): Promise<CalibratedTriple> {
  const wrong = TRUE.slice();
  for (const [name, by] of Object.entries({ "wide.f": 12, "wide.cx": 2, "L.ry": 2e-3, "R.rx": -1.5e-3 })) wrong[names.indexOf(name)]! += by;
  const { camera: lens } = toRecords(wrong), [C, L, R] = [...serials].map(camera) as never[];
  const undistort = new Undistort({ date: new Date(0), sensor_size: { width: 1440, height: 1080 }, camera_matrix: makeMat(Float64Array.of(lens.fx, 0, lens.cx, 0, lens.fy, lens.cy, 0, 0, 1), [3, 3]),
    dist_coeffs: makeMat(Float64Array.from(lens.distortion), [1, 5]), rvecs: [], tvecs: [], rms: 0 } as never);
  const [LE, RE] = await Promise.all((["L", "R"] as const).map(e => fitExtrinsicRegression(toExtrinsicDataset(wrong, e, { baselineMm: 200 }))));
  const inputs = { CI: { undistort, date: null, rms: null }, LE: LE!, RE: RE!, config: { drift_l: { x: 1e-3, y: 0 } } };
  const configPath = await tripleConfigPath(L!, C!, R!);
  await update(configPath, { drift_l: { x: 1e-3, y: 0 }, settle_time_us: 900 });
  return { leases: { L: { camera: L }, C: { camera: C }, R: { camera: R } }, inputs, conv: useCoordinateConversions(inputs), undistort, magnification: { L: LE!.magnification, R: RE!.magnification },
    zoomOverride: null, baselineMm: null, settleTimeUs: 900, configPath } as unknown as CalibratedTriple;
}
function solution(verdicts: Record<string, RigVerdict> = {}, faults: RigFaultCode[] = []) {
  return { x: TRUE, faults, holdout: { poses: 4, foveaMrad: 0.02, widePx: 0.03 }, derived: { baseline: { value: namedQuantities(TRUE).baseline!, sigma: 0.2 } },
    verdicts: { ...Object.fromEntries(QUANTITIES.map(n => [n, "pinned" as const])), ...verdicts } };
}
const apply = async (of: ReturnType<typeof solution>, scale: ScaleSource = "display", serials?: string) => {
  const triple = await savedTriple(serials);
  return { triple, application: await applicationOf(of, scale, triple) };
};
const written = (view: { changes: { name: string; writes: boolean }[] }) => view.changes.filter(c => c.writes).map(c => c.name);

describe("the computed Extrinsic datapoints", () => {
  it("are fitted by the record's loader to the steering of the solve", async () => {
    const baselineMm = namedQuantities(TRUE).baseline!, records = toRecords(TRUE);
    for (const eye of ["L", "R"] as const) {
      const fit = await fitExtrinsicRegression(toExtrinsicDataset(TRUE, eye, { baselineMm })), { a2v, a2h, magnification } = records.steering[eye];
      const cubic = ([x, y]: number[]) => [x! ** 3, x! * x! * y!, x! * y! * y!, y! ** 3, x! * x!, x! * y!, y! * y!, x!, y!, 1], dot = (a: number[], b: number[]) => a.reduce((sum, v, i) => sum + v * b[i]!, 0);
      for (const at of [[0, 0], [0.1, -0.06], [-0.12, 0.08]]) {
        const volts = fit.A2V.predict({ x: at[0]!, y: at[1]! }), terms = cubic(at);
        expect(Math.hypot(volts.x - dot(a2v[0]!, terms), volts.y - dot(a2v[1]!, terms))).toBeLessThan(0.1);
        // Where a frame corner lands. The loader's scale is the mean over the travel, toRecords' that at rest.
        const fitted = fit.A2H.predict({ x: at[0]!, y: at[1]! }), H = Array.from({ length: 9 }, (_, i) => fitted[i]!), G = a2h.map(row => dot(row, terms.slice(4)));
        const seen = (h: number[], u: number, v: number) => { const w = h[6]! * u + h[7]! * v + h[8]!; return [(h[0]! * u + h[1]! * v + h[2]!) / w, (h[3]! * u + h[4]! * v + h[5]!) / w]; };
        const [p, q] = [seen(H, 100, 100), seen(G, 100, 100)];
        const k = magnification / fit.magnification!;
        expect(Math.hypot((p[0]! - 720) * k - q[0]! + 720, (p[1]! - 540) * k - q[1]! + 540)).toBeLessThan(1);
      }
      expect(Math.abs(fit.magnification! / magnification - 1)).toBeLessThan(0.02);
    }
  });
});

describe("apply", () => {
  it("writes nothing before the press, then the whole calibration, and the loaders read it back", async () => {
    const { application, triple } = await apply(solution());
    const { view } = application;
    expect(view).toMatchObject({ fault: null, held: [], applied: null });
    expect(view.changes.every(c => c.writes)).toBe(true);
    expect([stored("calibrate-extrinsic"), stored("calibrate-intrinsic")]).toEqual([[], []]);
    expect(sent.save).not.toHaveBeenCalled();
    const of = (name: string) => view.changes.find(c => c.name === name)!;
    expect(of("wide.f").from! - of("wide.f").to).toBeCloseTo(12, 6);
    expect(of("L.pointing").from).toBeGreaterThan(1e-3);
    for (const eye of ["L", "R"]) expect(of(`${eye}.pointing`).to).toBeLessThan(0.2e-3);

    expect(await application.write()).toMatchObject({ applied: "saved" });
    expect([stored("calibrate-extrinsic").length, stored("calibrate-intrinsic").length]).toEqual([2, 1]);
    const { L, C, R } = triple.leases, loaded = await loadConversions(L.camera, C.camera, R.camera);
    expect(loaded.config).toMatchObject({ drift_l: null, drift_r: null, settle_time_us: 900, baseline_mm: namedQuantities(TRUE).baseline });
    expect(loaded.CI.undistort!.focal.x).toBeCloseTo(of("wide.f").to, 6);
    const angle = { x: 0.08, y: -0.05 }, [was, is] = [triple.inputs.LE.A2V.predict(angle), loaded.LE.A2V.predict(angle)];
    expect(Math.hypot(was.x - is.x, was.y - is.y)).toBeLessThan(1e-6);
    expect(sent.save.mock.calls[0]![0].map(r => [r.kind, r.role])).toEqual([["steering", "L"], ["steering", "R"], ["camera", "C"], ["rig", undefined]]);
    await expect(application.write()).rejects.toMatchObject({ code: "already_applied" });
  });

  it("keeps the lens and both eyes when one of their quantities is not pinned, and says which", async () => {
    const { application, triple } = await apply(solution({ "R.d": "weak" }), "display", "def");
    expect(application.view).toMatchObject({ held: ["R.d"], fault: null });
    expect(written(application.view)).toEqual(["baseline"]);
    await application.write();
    expect([stored("calibrate-extrinsic"), stored("calibrate-intrinsic")]).toEqual([[], []]);
    expect(sent.save.mock.calls[0]![0].map(r => r.kind)).toEqual(["rig"]);
    expect(triple.inputs.config.drift_l).toEqual({ x: 1e-3, y: 0 });
  });

  it("never saves a baseline that the millimetres came from", async () => {
    const { application } = await apply(solution(), "baseline", "ghi");
    expect(written(application.view)).not.toContain("baseline");
    expect(written(application.view)).toContain("L.zoom");
  });

  it.each([
    ["nothing_pinned", solution({ "wide.f": "unobservable", baseline: "weak" })],
    ["solve_diverged", solution({}, ["solve_diverged"])],
  ])("refuses with %s and leaves the store alone", async (code, of) => {
    const { application } = await apply(of, "display", "jkl");
    expect(application.view.fault).toMatchObject({ code });
    expect(written(application.view)).toEqual([]);
    await expect(application.write()).rejects.toMatchObject({ code });
    expect([stored("calibrate-extrinsic"), stored("calibrate-intrinsic")]).toEqual([[], []]);
    expect(sent.save).not.toHaveBeenCalled();
  });
});
