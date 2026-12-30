// Apply and Revert of one fixed solution, over a store in a temporary folder and a
// controller store in memory: when each refuses, what each writes and leaves, and
// what the loaders read back.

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

const kill = vi.hoisted(() => ({ after: Infinity }));
/** The store's writes, until the process "dies" after `kill.after` of them. */
vi.mock("@orchestrator/store-hub", async orig => {
  const real = await orig<typeof import("@orchestrator/store-hub")>();
  const alive = <A extends unknown[], R>(of: (...args: A) => R) => (...args: A) => { if (--kill.after < 0) throw new Error("killed"); return of(...args); };
  return { ...real, write: alive(real.write) };
});

import { EYES } from "@lib/eyes";
import { fitExtrinsicRegression, loadConversions, loadMotionCalibration, reloadCalibration, tripleConfigPath } from "@orchestrator/calibration";
import { controllerRecord, saveToController, storeHubHostCopy } from "@orchestrator/controller-calibration";
import { ControllerStore, recordToText, setActiveControllerStore } from "@orchestrator/controller-store";
import { saveRecord } from "@orchestrator/record-store";
import { clear, read, update, write } from "@orchestrator/store-hub";
import { extrinsicInner, intrinsicInner } from "@lib/calibration-records";
import type { SteeringFitInput } from "@lib/controller-calibration";
import { gazeAt } from "@lib/rig-records";
import type { RigSight } from "@lib/rig-solve";
import { applicationOf, baselineOf, controllerCopy, refusalOf, resend, savedRunOf } from "@modules/calibrate-rig/apply";
import { makeStoreDevice } from "./helpers/fake-store-device";

const { oracle } = JSON.parse(readFileSync(new URL("./fixtures/rig-solve.json", import.meta.url), "utf8")).cases[0] as { oracle: { x: number[] } };
const TRUE = Float64Array.from(oracle.x), names = parameterNames((TRUE.length - targetAt(0)) / 6), QUANTITIES = [...Object.keys(TOLERANCE), "baseline"];
const BASELINE = namedQuantities(TRUE).baseline!;

let folder = "", previous: string | undefined;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "calibrate-rig-apply-"));
  previous = process.env.FOVEA_DATA_PATH;
  process.env.FOVEA_DATA_PATH = folder;
  kill.after = Infinity;
});
afterEach(() => {
  setActiveControllerStore(null);
  if (previous === undefined) delete process.env.FOVEA_DATA_PATH;
  else process.env.FOVEA_DATA_PATH = previous;
  rmSync(folder, { recursive: true });
});
const stored = (kind: string) => existsSync(join(folder, "store", kind)) ? readdirSync(join(folder, "store", kind)) : [];

/** The rig with the lens and the eyes a little wrong: the calibration before a run. */
const WRONG = TRUE.slice();
for (const [name, by] of Object.entries({ "wide.f": 12, "wide.cx": 2, "L.ry": 2e-3, "R.rx": -1.5e-3 })) WRONG[names.indexOf(name)]! += by;
const lensOf = (x: Float64Array) => {
  const { camera: lens } = toRecords(x);
  return { sensor_size: { width: 1440, height: 1080 }, camera_matrix: makeMat(Float64Array.of(lens.fx, 0, lens.cx, 0, lens.fy, lens.cy, 0, 0, 1), [3, 3]),
    dist_coeffs: makeMat(Float64Array.from(lens.distortion), [1, 5]), rvecs: [], tvecs: [] };
};
const camera = (serial: string) => ({ vendor: "V", model: "M", serial, getFeatureInt: (n: string) => (n === "Width" ? 1440 : 1080) }) as never;
const gain = { value: 0.0125, min: 0.01, max: 0.015 }, axis = { resonanceHz: { value: 900, min: 850, max: 950 }, q: { value: 4, min: 3, max: 5 }, gainRadPerVolt: gain, delayUs: { value: 20, min: 0, max: 50 }, tiltLimitRad: 0.125 };
const MIRROR = { x: axis, y: axis, filter: { model: "bessel5" as const, measuredHz: 120, profileHz: [120, 0] as [number, number], cornerPerSetting: 0.625 }, voltageLimit: 85, slewVoltsPerMs: 40 };
const DRIFT = { x: 0.25 / 256, y: -0.5 / 256 };

/** The store's documents are cached by path, so each rig has its own serials. */
let rigs = 0;
/** A calibrated rig: records and config on the host, and with `stored` a whole set on the controller that only it knows the baseline of. */
async function rig({ stored = true, mirrors = true, steering = true } = {}) {
  const n = ++rigs * 10, serials = { L: `${n + 1}`, C: `${n + 2}`, R: `${n + 3}` };
  const [L, C, R] = [camera(serials.L), camera(serials.C), camera(serials.R)], configPath = await tripleConfigPath(L, C, R), ids: Record<string, string> = {};
  const cameraKey = (role: "L" | "C" | "R") => `V_M_${serials[role]}`;
  for (const role of EYES) ids[role] = await saveRecord(extrinsicInner([...toExtrinsicDataset(WRONG, role, { baselineMm: 190 }), ...toExtrinsicDataset(WRONG, role, { baselineMm: 190, grid: 2 }).slice(0, rigs % 4)]), { cameraKey: cameraKey(role), role });
  ids.C = await saveRecord(intrinsicInner({ ...lensOf(WRONG), rms: n }), { cameraKey: cameraKey("C"), role: "C" });
  await update(configPath, { nickname: "rig", drift_l: { ...DRIFT, roll: 1e-3 }, settle_time_us: 900 });

  const fake = makeStoreDevice(), controller = { device: fake.device as never, serialNumber: `c${n}`, connected: true, enabled: false };
  /** The controller as the next connection, or the next process, finds it. */
  const connect = async () => {
    const store = new ControllerStore(controller, { hostCopy: storeHubHostCopy, now: fake.clock.now, sleep: fake.clock.sleep });
    fake.clock.advance(1000);
    await store.resume();
    await store.sync(true);
    await store.bind({ L: +serials.L, C: +serials.C, R: +serials.R });
    setActiveControllerStore(store);
    return store;
  };
  const store = await connect();
  if (stored) {
    const fits = { L: await fitExtrinsicRegression(toExtrinsicDataset(WRONG, "L", { baselineMm: 190 })), R: await fitExtrinsicRegression(toExtrinsicDataset(WRONG, "R", { baselineMm: 190 })) };
    await store.save(await Promise.all([
      ...(steering ? EYES : []).map(role => controllerRecord({ kind: "steering", role, camera: serials[role], id: ids[role]!, fit: fits[role] as unknown as SteeringFitInput, drift: role === "L" ? DRIFT : null, magnification: fits[role].magnification })),
      controllerRecord({ kind: "camera", role: "C", camera: serials.C, id: ids.C!, calibration: lensOf(WRONG) as never }),
      controllerRecord({ kind: "rig", config: { baseline_mm: 190, settle_time_us: 1500, trigger_delay_us: 12, response_delay_us: 34, ring_lead_us: 56 } }),
      ...(mirrors ? EYES : []).map(role => controllerRecord({ kind: "mirror", role, record: MIRROR })),
    ]), { L: +serials.L, C: +serials.C, R: +serials.R });
  }
  const triple = { leases: { L: { camera: L }, C: { camera: C }, R: { camera: R } }, configPath } as unknown as CalibratedTriple;
  await reloadCalibration(triple);
  return { triple, controller, fake, connect, store, ids, load: () => loadConversions(L, C, R), host: () => read<Record<string, unknown>>(configPath, {}) };
}

/** Pictures the solve did not see, of a rig that is `x`. */
function sightsOf(x: Float64Array, across = [-60, 0, 60]): RigSight[] {
  const { distortion: [k1, k2, p1, p2], fx, cx, cy } = toRecords(x).camera;
  // Near ones too, which no records made for 3 m can point at.
  return [3000, 1500].flatMap((z, placement) => EYES.flatMap(eye => across.flatMap(a => [-40, 40].map(b => {
    const [gx, gy] = gazeAt(x, eye, [a, b], z), u = gx / z, v = gy / z, r2 = u * u + v * v, d = 1 + r2 * (k1! + r2 * k2!);
    return { eye, placement, volts: [a, b] as const, z, wide: [fx * (u * d + 2 * p1! * u * v + p2! * (r2 + 2 * u * u)) + cx, fx * (v * d + p1! * (r2 + 2 * v * v) + 2 * p2! * u * v) + cy] as const };
  }))));
}
function solution(verdicts: Record<string, RigVerdict> = {}, faults: RigFaultCode[] = [], seen = TRUE) {
  return { x: TRUE, faults, holdout: { poses: 4, visits: 0, foveaMrad: 0.02, widePx: 0.03, sights: sightsOf(seen), x: TRUE }, derived: { baseline: { value: BASELINE, sigma: 0.2 } },
    verdicts: { ...Object.fromEntries(QUANTITIES.map(n => [n, "pinned" as const])), ...verdicts } };
}
const solvedOn = async ({ triple }: Awaited<ReturnType<typeof rig>>, of = solution(), scale: ScaleSource = "display") => applicationOf(of, scale, triple, await baselineOf(triple));
type Rig = Awaited<ReturnType<typeof rig>>;
const PROBE = { x: 0.08, y: -0.05 };
/** What a loaded calibration does, to compare two of them. */
const behaviour = ({ LE, RE, CI, config }: Awaited<ReturnType<typeof loadConversions>>) => {
  const [l, r] = [LE, RE].map(fit => fit.A2V.predict(PROBE));
  return { l: l!, r: r!, focal: CI.undistort!.focal.x, baseline: config.baseline_mm ?? null, drift: [config.drift_l?.x ?? 0, config.drift_l?.y ?? 0, config.drift_l?.roll ?? 0], settle: config.settle_time_us, delays: [config.trigger_delay_us, config.response_delay_us, config.ring_lead_us] };
};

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

it("a refusal names what makes the solve no result before what is not known of it", () => {
  const all = { faults: ["solves_disagree", "solve_diverged"] as RigFaultCode[], held: ["R.d", "baseline"], unjudged: true, worse: true };
  const order = [all, { ...all, faults: ["solves_disagree"] as RigFaultCode[] }, { ...all, faults: [] }, { ...all, faults: [], held: [] }, { ...all, faults: [], held: [], unjudged: false }];
  expect(order.map(of => refusalOf(of)!.code)).toEqual(["solve_diverged", "solves_disagree", "not_pinned", "not_judged", "worse_than_saved"]);
  expect(refusalOf(order[2]!)!.message).toContain("R.d, baseline");
  // Any other finding of the solver is shown and does not hold the set.
  expect(refusalOf({ faults: ["platform_slip"], held: [], unjudged: false, worse: false })).toBeNull();
});

describe("apply", () => {
  it("writes nothing before the press, then the lens, both eyes and their baseline, and the loaders read the set back", async () => {
    const r = await rig({ stored: false }), application = await solvedOn(r), before = stored("calibrate-extrinsic").length, { view } = application;
    expect(view).toMatchObject({ fault: null, held: [], saved: false });
    const of = (name: string) => view.changes.find(c => c.name === name)!;
    expect(of("wide.f").from! - of("wide.f").to!).toBeCloseTo(12, 6);
    expect(of("L.drift.roll")).toMatchObject({ from: 1e-3, to: 0 });
    for (const eye of EYES) { expect(of(`${eye}.pointing`).from).toBeGreaterThan(1e-3); expect(of(`${eye}.pointing`).to).toBeLessThan(0.2e-3); }

    await application.write();
    expect(application.view.saved).toBe(true);
    expect(stored("calibrate-extrinsic").length).toBe(before + 2);
    const loaded = await r.load();
    expect(await r.host()).toMatchObject({ nickname: "rig", drift_l: null, drift_r: null, settle_time_us: 900, baseline_mm: BASELINE });
    expect(loaded.CI.undistort!.focal.x).toBeCloseTo(of("wide.f").to!, 3);
    expect(loaded.config.baseline_mm).toBeCloseTo(BASELINE, 4);
    const fit = await fitExtrinsicRegression(toExtrinsicDataset(TRUE, "L", { baselineMm: BASELINE })), want = fit.A2V.predict(PROBE), got = loaded.LE.A2V.predict(PROBE);
    expect(Math.hypot(want.x - got.x, want.y - got.y)).toBeLessThan(1e-3);
    expect((await savedRunOf(r.triple))!.view).toMatchObject({ action: "applied", controller: "saved", refusal: null, held: null });
    await expect(application.write()).rejects.toMatchObject({ code: "already_applied" });
  });

  it("holds the whole set while one judged quantity is not pinned", async () => {
    const r = await rig(), application = await solvedOn(r, solution({ "R.d": "weak", baseline: "weak" })), before = await r.host();
    expect(application.view).toMatchObject({ held: ["R.d", "baseline"], fault: { code: "not_pinned" } });
    await expect(application.write()).rejects.toMatchObject({ code: "not_pinned" });
    expect(await r.host()).toEqual(before);
    expect(await savedRunOf(r.triple)).toBeNull();
  });

  it("keeps the baseline that gave the millimetres, though only the controller knows it", async () => {
    const r = await rig(), of = { ...solution(), derived: { baseline: { value: 190, sigma: 0 } } }, application = await solvedOn(r, { ...of, verdicts: { ...of.verdicts, baseline: "weak" } }, "baseline");
    expect((await r.host()).baseline_mm).toBeUndefined();
    expect(application.view.changes.find(c => c.name === "baseline")).toMatchObject({ from: 190, to: 190 });
    await application.write();
    expect(behaviour(await r.load())).toMatchObject({ baseline: 190, settle: 1500, delays: [12, 34, 56] });
  });

  it.each([
    ["solve_diverged", solution({}, ["solve_diverged"])],
    // The pictures show a rig that is as the saved calibration says.
    ["worse_than_saved", solution({}, [], WRONG)],
    ["solves_disagree", solution({}, ["solves_disagree"])],
    ["not_judged", { ...solution(), holdout: { ...solution().holdout, sights: [] } }],
    ["not_judged", { ...solution(), holdout: { ...solution().holdout, sights: sightsOf(TRUE).filter(s => s.eye === "L") } }],
  ])("refuses with %s", async (code, of) => {
    const application = await solvedOn(await rig(), of);
    expect(application.view.fault).toMatchObject({ code });
    await expect(application.write()).rejects.toMatchObject({ code });
  });

  it("refuses a lens that is wrong, by the pictures of every placement", async () => {
    // One picture per eye near 3 m, straight ahead, where a focal length does not show.
    const of = solution(), sights = of.holdout.sights.filter(s => s.placement === 1), ahead = sightsOf(TRUE, [0]).filter(s => s.placement === 0);
    const off = TRUE.slice();
    off[names.indexOf("wide.f")]! += 12;
    const r = await rig();
    await (await solvedOn(r)).write();
    const judged = async (x: Float64Array, seen: RigSight[]) => (await solvedOn(r, { ...of, holdout: { ...of.holdout, x, sights: seen } })).view.fault;
    expect(await judged(TRUE, [...ahead, ...sights])).toBeNull();
    expect(await judged(off, ahead)).toBeNull();
    expect(await judged(off, [...ahead, ...sights])).toMatchObject({ code: "worse_than_saved" });
  });

  it("refuses once the stored baseline is another", async () => {
    const r = await rig(), application = await solvedOn(r);
    await update(r.triple.configPath, { baseline_mm: 210 });
    await expect(application.write()).rejects.toMatchObject({ code: "baseline_changed" });
    expect(application.view.fault).toMatchObject({ code: "baseline_changed" });
    expect(await savedRunOf(r.triple)).toBeNull();
    expect(stored("calibration-previous")).toEqual([]);
  });

  it("leaves the drive of the mirrors alone, as Extrinsic does, and only marks their records stale", async () => {
    const r = await rig();
    const drive = async () => {
      const { calibration } = await loadMotionCalibration(r.triple, { serialNumber: "x", firmware: null, bias: 90 });
      const mirrors = r.store.snapshot().records.filter(record => record.kind === "mirror");
      return { limits: calibration.mirror?.records.map(m => m.voltageLimit), bound: mirrors.map(({ id, bound }) => [id, bound]) };
    };
    const before = await drive();
    expect(before).toMatchObject({ limits: [85, 85], bound: [[expect.any(String), true], [expect.any(String), true]] });
    await (await solvedOn(r)).write();
    expect(await drive()).toEqual(before);
    expect((await savedRunOf(r.triple))!.view.mirrorDynamics).toBe("stale");
    await (await savedRunOf(r.triple))!.revert();
    expect(await drive()).toEqual(before);
    expect((await savedRunOf(r.triple))!.view.mirrorDynamics).toBe("current");
    // What Extrinsic sends.
    const fit = await fitExtrinsicRegression(toExtrinsicDataset(TRUE, "L", { baselineMm: 200 })) as unknown as SteeringFitInput;
    await saveToController([...EYES.map(role => ({ kind: "steering" as const, role, camera: r.triple.leases[role].camera.serial, fit })), { kind: "rig", config: { baseline_mm: 200 } }]);
    await reloadCalibration(r.triple);
    expect(await drive()).toEqual(before);
  });

  it("marks the mirrors stale though the controller held no steering", async () => {
    const r = await rig({ steering: false });
    await (await solvedOn(r)).write();
    expect((await savedRunOf(r.triple))!.view.mirrorDynamics).toBe("stale");
  });
});

describe("a write cut short", { timeout: 60_000 }, () => {
  // Every write of the commit: store-commit.test.ts.
  it.each([[0, "old"], [1, "new"], [5, "new"]])("after %i writes leaves the %s set, whole, on the next load", async (after, set) => {
    const r = await rig({ stored: false });
    setActiveControllerStore(null);
    const old = behaviour(await r.load()), application = await solvedOn(r);
    kill.after = after;
    await expect(application.write()).rejects.toThrow("killed");
    kill.after = Infinity;
    const now = behaviour(await r.load());
    if (set === "old") return expect(now).toEqual(old);
    expect(now).toMatchObject({ focal: expect.closeTo(TRUE[0]!, 2), baseline: BASELINE, drift: [0, 0, 0] });
    for (const eye of ["l", "r"] as const) expect(now[eye]).not.toEqual(old[eye]);
  });
});

describe("a write that failed", { timeout: 60_000 }, () => {
  it("is completed by the next press, and the way back still leads to what was there before", async () => {
    for (const after of [1, 4, 8]) {
      const r = await rig(), old = behaviour(await r.load()), host = await r.host(), application = await solvedOn(r);
      kill.after = after;
      const died = await application.write().then(() => false, () => true);
      kill.after = Infinity;
      expect(died).toBe(true);
      await r.load();                                         // the next load completes it
      await application.write();
      expect(behaviour(await r.load()).focal).toBeCloseTo(TRUE[0]!, 2);
      await (await savedRunOf(r.triple))!.revert();
      expect(behaviour(await r.load()).focal).toBeCloseTo(old.focal, 3);
      expect(await r.host()).toEqual(host);
    }
  });

  it("starts anew when nothing of it was written", async () => {
    const r = await rig(), application = await solvedOn(r);
    kill.after = 0;
    await expect(application.write()).rejects.toThrow("killed");
    kill.after = Infinity;
    await update(r.triple.configPath, { baseline_mm: 210 });
    await expect(application.write()).rejects.toMatchObject({ code: "baseline_changed" });
  });

  it("keeps what Settings writes between a crash and the next load", async () => {
    const r = await rig({ stored: false }), application = await solvedOn(r);
    kill.after = 1;
    await expect(application.write()).rejects.toThrow("killed");
    kill.after = Infinity;
    await update(r.triple.configPath, { nickname: "renamed", settle_time_us: 700 });
    await r.load();
    expect(await r.host()).toMatchObject({ nickname: "renamed", settle_time_us: 700, baseline_mm: BASELINE, drift_l: null });
  });

  it("owes the controller its records from the first write on", async () => {
    const r = await rig(), application = await solvedOn(r);
    kill.after = 1;
    await expect(application.write()).rejects.toThrow("killed");
    kill.after = Infinity;
    const next = await r.connect();
    expect(next.pending).toBe(4);
    expect(behaviour(await r.load()).focal).toBeCloseTo(TRUE[0]!, 2);
    await resend(r.triple);
    expect(next.pending).toBe(0);
    expect((await savedRunOf(r.triple))!.view).toMatchObject({ controller: "saved", held: null });
  });
});

describe("the controller's copy", () => {
  it("is told from what waits for the controller the run was for", async () => {
    const sent = [recordToText(await controllerRecord({ kind: "rig", config: { baseline_mm: 190 } }))], run = { controller: "a", sent };
    const store = { key: "a", controller: { connected: true, enabled: false }, waiting: () => null as never, lastRefusal: null }, waits = { ...store, waiting: () => ({}) as never };
    const refused = { ...waits, lastRefusal: { code: "store_refused", message: "worn" } };
    const seen = [
      controllerCopy({ controller: null, sent: [] }, store), controllerCopy(run, null), controllerCopy(run, { ...store, key: "b" }), controllerCopy(run, { ...store, controller: { connected: false, enabled: false } }),
      controllerCopy(run, store), controllerCopy(run, waits), controllerCopy(run, refused), controllerCopy(run, { ...refused, controller: { connected: true, enabled: true } }),
    ];
    expect(seen.map(({ controller, refusal }) => [controller, refusal?.code ?? null])).toEqual([
      ["local", "no_controller"], ["local", "no_controller"], ["local", "no_controller"], ["local", "no_controller"],
      ["saved", null], ["pending", null], ["local", "store_refused"], ["pending", null],
    ]);
  });

  it("waits while the mirror output is on, outlives the process, and is written with it off", async () => {
    const r = await rig();
    r.controller.enabled = true;
    await (await solvedOn(r)).write();
    expect((await savedRunOf(r.triple))!.view.controller).toBe("pending");
    const next = await r.connect();
    expect(next.pending).toBe(4);
    expect((await savedRunOf(r.triple))!.view.controller).toBe("pending");
    // Every app uses the new set already.
    expect(behaviour(await r.load()).baseline).toBeCloseTo(BASELINE, 4);
    r.controller.enabled = false;
    await next.flush();
    expect((await savedRunOf(r.triple))!.view.controller).toBe("saved");
    expect((await r.connect()).pending).toBe(0);
  });

  it("can be sent again when the controller did not take it, and every app uses the new set meanwhile", async () => {
    const r = await rig(), application = await solvedOn(r);
    r.controller.connected = false;
    await application.write();
    expect((await savedRunOf(r.triple))!.view).toMatchObject({ controller: "local", held: { code: "no_controller" } });
    expect(behaviour(await r.load())).toMatchObject({ focal: expect.closeTo(TRUE[0]!, 2), drift: [0, 0, 0] });
    await expect(resend(r.triple)).rejects.toMatchObject({ code: "no_controller" });
    await expect(application.write()).rejects.toMatchObject({ code: "already_applied" });
    r.controller.connected = true;
    await resend(r.triple);
    expect((await savedRunOf(r.triple))!.view).toMatchObject({ controller: "saved", held: null });
    expect(behaviour(await r.load()).focal).toBeCloseTo(TRUE[0]!, 2);
  });

  it("does not replace a newer set from elsewhere until Resend is pressed", async () => {
    const r = await rig(), application = await solvedOn(r), slots = r.store.snapshot().records;
    r.controller.enabled = true;
    await application.write();
    r.controller.enabled = false;
    // Another computer, with a store of its own.
    const elsewhere = new ControllerStore(r.controller, { hostCopy: { load: async () => ({}), save: async () => {}, loadLastBinding: async () => null, saveLastBinding: async () => {}, saveLastSeen: async () => {}, loadPending: async () => null, savePending: async () => {} }, now: r.fake.clock.now, sleep: r.fake.clock.sleep });
    r.fake.clock.advance(1000);
    await elsewhere.save([{ kind: "rig", subject: "rig", cameraSerial: 0, id: "ab".repeat(16), payload: slots.find(s => s.kind === "rig")!.decoded!.payload } as never]);
    const store = await r.connect();
    await expect(store.flush()).rejects.toMatchObject({ code: "newer_on_controller" });
    expect((await savedRunOf(r.triple))!.view).toMatchObject({ controller: "local", refusal: { code: "newer_on_controller" } });
    await resend(r.triple);
    expect((await savedRunOf(r.triple))!.view).toMatchObject({ controller: "saved", refusal: null });
  });

  it("says why the controller refused", async () => {
    const r = await rig(), application = await solvedOn(r);
    vi.spyOn(r.controller.device as unknown as { store: () => Promise<never> }, "store").mockRejectedValue(new Error("flash worn"));
    await application.write();
    expect((await savedRunOf(r.triple))!.view).toMatchObject({ controller: "local", refusal: { code: "store_refused", message: "flash worn" } });
  });

  it("drops what a superseded write left waiting", async () => {
    const r = await rig(), old = r.store.snapshot().records.filter(x => x.kind === "mirror").map(x => x.id);
    r.controller.enabled = true;
    await (await solvedOn(r)).write();
    await (await savedRunOf(r.triple))!.revert();
    await (await solvedOn(r)).write();
    expect(r.store.pending).toBe(4);
    r.controller.enabled = false;
    await r.store.flush();
    expect(r.store.snapshot().records.filter(x => x.kind === "mirror" && x.bound).map(x => x.id)).toEqual(old);
    expect((await savedRunOf(r.triple))!.view).toMatchObject({ controller: "saved", mirrorDynamics: "stale", held: null });
    expect(behaviour(await r.load()).focal).toBeCloseTo(TRUE[0]!, 2);
  });

  it("never lends its steering to a newer lens of the host", async () => {
    const r = await rig({ stored: false }), fit = await fitExtrinsicRegression(toExtrinsicDataset(WRONG, "L", { baselineMm: 190 }));
    await r.store.save(await Promise.all(EYES.map(role => controllerRecord({ kind: "steering", role, camera: r.triple.leases[role].camera.serial, id: r.ids[role]!, fit: fit as unknown as SteeringFitInput }))));
    const named = (await r.load()).LE.A2V;
    expect("feature_names" in named || named.constructor === Object).toBe(true);
    const application = await solvedOn(r);
    r.controller.connected = false;
    await application.write();
    const loaded = await r.load(), want = (await fitExtrinsicRegression(toExtrinsicDataset(TRUE, "L", { baselineMm: BASELINE }))).A2V.predict(PROBE), got = loaded.LE.A2V.predict(PROBE);
    expect(Math.hypot(want.x - got.x, want.y - got.y)).toBeLessThan(1e-4);
    expect(loaded.CI.undistort!.focal.x).toBeCloseTo(TRUE[0]!, 3);
  });
});

describe("revert", () => {
  it.each([true, false])("puts back what was in force, controller set first: %s", async stored => {
    const r = await rig({ stored }), old = behaviour(await r.load()), host = await r.host(), application = await solvedOn(r);
    await application.write();
    // Another process: only the store is left.
    await r.connect();
    await (await savedRunOf(r.triple))!.revert();
    const back = behaviour(await r.load());
    for (const eye of ["l", "r"] as const) expect(Math.hypot(back[eye].x - old[eye].x, back[eye].y - old[eye].y)).toBeLessThan(1e-3);
    expect(back).toMatchObject({ focal: expect.closeTo(old.focal, 3), baseline: old.baseline, settle: old.settle, delays: old.delays });
    back.drift.forEach((v, i) => expect(v).toBeCloseTo(old.drift[i]!, 8));
    expect(await r.host()).toEqual(host);
    expect((await savedRunOf(r.triple))!.view).toMatchObject({ action: "reverted", controller: "saved", held: { code: "nothing_saved" } });

    // Formatting and restoring the controller gives what was reverted to, not the run.
    const store = await r.connect();
    await store.format();
    await store.restore();
    expect(behaviour(await r.load()).focal).toBeCloseTo(old.focal, 3);

    // And the run can be saved again.
    await (await solvedOn(r)).write();
    expect(behaviour(await r.load()).focal).toBeCloseTo(TRUE[0]!, 2);
  });

  /** Every document of the store folder, to put back as a copy of the folder would. */
  const documents = () => (readdirSync(join(folder, "store"), { recursive: true }) as string[]).filter(f => f.endsWith(".json")).map(f => f.slice(0, -5).split("/"));

  it("gives what was applied, not what it replaced, after a format and a restore", async () => {
    const r = await rig();
    await (await solvedOn(r)).write();
    await r.store.format();
    await r.store.restore();
    expect(behaviour(await r.load())).toMatchObject({ focal: expect.closeTo(TRUE[0]!, 2), baseline: expect.closeTo(BASELINE, 4) });
  });

  it.each([[true, "old"], [false, "new"]])("can be done by hand with a copy of the store folder, formatted first: %s gives the %s set", async (formatted, gives) => {
    const r = await rig(), old = behaviour(await r.load()), copy = await Promise.all(documents().map(async path => [path, await read<unknown>(path, null)] as const));
    await (await solvedOn(r)).write();
    if (formatted) await r.store.format();
    setActiveControllerStore(null);
    const kept = new Set(copy.map(([path]) => path.join("/")));
    for (const path of documents()) if (!kept.has(path.join("/"))) await clear(path);
    for (const [path, value] of copy) await write(path, value);
    const store = await r.connect();
    if (!formatted) await store.format();
    await store.restore();
    const now = behaviour(await r.load());
    if (gives === "old") expect(now).toMatchObject({ focal: expect.closeTo(old.focal, 3), baseline: old.baseline, settle: old.settle, delays: old.delays });
    else expect(now.focal).toBeCloseTo(TRUE[0]!, 2);
  });

  const later = () => new Promise(resolve => setTimeout(resolve, 5));
  it.each([
    ["left steering", async (r: Rig) => void await saveRecord(extrinsicInner(toExtrinsicDataset(WRONG, "L", { baselineMm: 200, grid: 5 })), { cameraKey: `V_M_${r.triple.leases.L.camera.serial}`, role: "L" })],
    ["wide lens", async (r: Rig) => void await saveRecord(intrinsicInner({ ...lensOf(WRONG), rms: 0.77 }), { cameraKey: `V_M_${r.triple.leases.C.camera.serial}`, role: "C" })],
    ["right steering", async (r: Rig) => void await saveRecord(extrinsicInner(toExtrinsicDataset(WRONG, "R", { baselineMm: 200, grid: 5 })), { cameraKey: `V_M_${r.triple.leases.R.camera.serial}`, role: "R" })],
    ["drift", async (r: Rig) => void await update(r.triple.configPath, { drift_l: { x: 0, y: 0, roll: 1e-4 } })],
    ["baseline", async (r: Rig) => void await update(r.triple.configPath, { baseline_mm: 201 })],
    ["controller", async (r: Rig) => void await saveToController([{ kind: "rig", config: { baseline_mm: BASELINE, settle_time_us: 5 } }])],
  ])("is withdrawn, naming it, once stored otherwise: %s", async (what, change) => {
    const r = await rig();
    await (await solvedOn(r)).write();
    // Offered before the change and pressed after it.
    const offered = (await savedRunOf(r.triple))!;
    expect(offered.view.held).toBeNull();
    await later();
    await change(r);
    const now = behaviour(await r.load());
    expect((await savedRunOf(r.triple))!.view.held).toMatchObject({ code: "changed_since", message: expect.stringContaining(what) });
    await expect(offered.revert()).rejects.toMatchObject({ code: "changed_since" });
    expect(behaviour(await r.load())).toEqual(now);
  });
});
