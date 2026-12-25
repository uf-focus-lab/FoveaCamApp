// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// A homography undistort brick linked to a motion stream's pose, fed by a
// host-clocked synthetic camera, and the checks the fake-controller and
// simulator tests share.
import { attachBrick, detachBrick, createSource, releaseSource, advertise, drop } from "./bricks.ts";
import assert from "node:assert/strict";
import { Graph, Pipe, Testing, steadyNowNs } from "core";
import { type Calibration, type ExposureRecord, type EyeModel, type Vec2, __steeringHomography, open } from "core/Motion";
import { sleep, waitUntil } from "./sim.ts";

type Motion = ReturnType<typeof open>;
type Applied = NonNullable<ReturnType<typeof Testing.undistortTrace>>[number];

const cubicTerms = ({ x, y }: Vec2) => [x * x * x, x * x * y, x * y * y, y * y * y, x * x, x * y, y * y, x, y, 1];
const quadraticTerms = ({ x, y }: Vec2) => [x * x, x * y, y * y, x, y, 1];
const dot = (a: readonly number[], b: readonly number[]) => a.reduce((s, v, i) => s + v * b[i]!, 0);

type Model = { a2v: { x: number[]; y: number[] }; v2a: { x: number[]; y: number[] }; drift: Vec2; a2h: number[][] };

function model(gain: number, skew: number, drift: Vec2): Model {
  //            x³      x²y    xy²   y³     x²     xy    y²     x          y           1
  const a2v = {
    x: [0, 0, 0, 0, 0, 0, 0, 1 / gain, skew, 0],
    y: [0, 0, 0, 0, 0, 0, 0, -skew, 1 / gain, 0],
  };
  const v2a = {
    x: [2e-5, -1e-5, 3e-6, 0, 4e-4, -2e-4, 1e-4, gain, -skew * gain * gain, 1e-3],
    y: [0, 3e-6, -1e-5, 2e-5, -1e-4, 3e-4, 2e-4, skew * gain * gain, gain, -2e-3],
  };
  //          x²       xy      y²      x        y        1
  const a2h = [
    [1.2e-3, 4e-4, -2e-4, 2.1e-3, -3e-4, 0.97],
    [-3e-4, 1.1e-3, 2e-4, 1.4e-3, 2.6e-3, 0.012],
    [2.5, -1.25, 0.75, 812.5, 31.25, 640.5],
    [2e-4, -5e-4, 9e-4, -1.6e-3, 1.9e-3, -0.011],
    [8e-4, 3e-4, -1.3e-3, 4e-4, 2.4e-3, 1.02],
    [-0.5, 1.75, 2.25, -22.5, 805.25, 480.25],
    [1e-6, 2e-6, -1e-6, 4e-5, -3e-5, 1e-4],
    [-2e-6, 1e-6, 3e-6, -2e-5, 5e-5, -1e-4],
    [1e-5, -2e-5, 1e-5, 3e-4, -2e-4, 1],
  ];
  return { a2v, v2a, drift, a2h };
}

export const MODELS: [Model, Model] = [model(1.02, 0.01, { x: 0.031, y: -0.017 }), model(0.97, -0.02, { x: -0.022, y: 0.008 })];

/** The host's chain, as the app's stored maps evaluate it: v2a plus drift, then a2h. */
export function hostHomography(m: Model, volts: Vec2): number[] {
  const t = cubicTerms(volts);
  const angle = { x: dot(m.v2a.x, t) + m.drift.x, y: dot(m.v2a.y, t) + m.drift.y };
  const q = quadraticTerms(angle);
  return m.a2h.map((row) => dot(row, q));
}

export function calibration(extra: Calibration = {}): Calibration {
  return { id: "pose-link", eyeModels: MODELS as unknown as [EyeModel, EyeModel], ...extra };
}

const maxAbs = (a: readonly number[], b: readonly number[]) => Math.max(...a.map((v, i) => Math.abs(v - b[i]!)));

/** Native chain vs the host chain over ±20 V. */
export function parityGrid(): { points: number; maxAbs: number; maxRel: number } {
  let worst = 0, rel = 0, points = 0;
  for (const [e, m] of MODELS.entries())
    for (let x = -20; x <= 20; x += 0.5)
      for (let y = -20; y <= 20; y += 0.5) {
        const volts = { x: x + 0.123 * e, y: y - 0.071 };
        const native = __steeringHomography(m as unknown as EyeModel, volts)!;
        const host = hostHomography(m, volts);
        worst = Math.max(worst, maxAbs(native, host));
        rel = Math.max(rel, ...native.map((v, i) => Math.abs(v - host[i]!) / Math.max(1e-300, Math.abs(host[i]!))));
        points++;
      }
  return { points, maxAbs: worst, maxRel: rel };
}

/** Pose angles are each eye model's own angle of the pose volts, drift included,
 *  and null under an identity model. */
export function poseAngles(motion: ReturnType<typeof open>, label: string, report: string[]): void {
  let worst = 0;
  for (const [i, m] of MODELS.entries()) {
    const eye = motion.poseAt(steadyNowNs())?.[i ? "right" : "left"];
    assert.ok(eye?.angles && eye.mirror?.angles, `${label}: eye ${i} pose has angles`);
    for (const [angles, volts] of [[eye.angles, eye.volts], [eye.mirror.angles, eye.mirror.volts]] as const) {
      const t = cubicTerms({ x: angles.x - m.drift.x, y: angles.y - m.drift.y });
      worst = Math.max(worst, Math.abs(dot(m.a2v.x, t) - volts.x), Math.abs(dot(m.a2v.y, t) - volts.y));
    }
  }
  assert.ok(worst < 1e-6, `${label}: a2v(angles - drift) vs pose volts ${worst}`);
  motion.setCalibration({ id: "identity", eyeModels: ["identity", "identity"] });
  const raw = motion.poseAt(steadyNowNs())?.left;
  assert.equal(raw?.angles, null, `${label}: identity pose angles`);
  assert.equal(raw?.mirror?.angles ?? null, null, `${label}: identity mirror angles`);
  report.push(`${label}: pose angles invert the eye model within ${worst.toExponential(1)} V; null under identity`);
}

const WIDTH = 32, HEIGHT = 24;
const image = Object.assign(Uint8Array.from({ length: WIDTH * HEIGHT * 4 }, (_, i) => (i * 37) % 251), {
  shape: [HEIGHT, WIDTH] as [number, number],
  channels: 4,
});

/** The camera exposure the synthetic frames carry; their stamp marks its end. */
const EXPOSURE_US = 3000;
const halfExposureNs = (us: number) => BigInt(us * 500);

/** A homography undistort brick on a 250 fps host-clocked synthetic camera,
 *  or on frames pushed one by one. */
export class PoseBrick {
  readonly source: string;
  readonly pipe: string;
  private epoch: number | null = null;

  constructor(name: string, camera = true) {
    this.source = `test/${name}/source`;
    this.pipe = `test/${name}/undistort`;
    assert.equal(camera ? createSource(this.source, image, 250, true, EXPOSURE_US) : createSource(this.source), true);
    advertise({ id: this.pipe, width: WIDTH, height: HEIGHT, channels: 4, pixelFormat: "RGBA8", dtype: "U8", stride: WIDTH * 4, bytesPerFrame: image.byteLength, ringDepth: 4 });
    assert.equal(attachBrick("undistort", this.pipe, { inputs: [this.source], params: { homography: true } }), true);
    this.epoch = Pipe.connect(this.pipe).epoch;
    assert.equal(Testing.traceUndistort(this.pipe, 4096), true);
  }

  take(): Applied[] {
    return Testing.undistortTrace(this.pipe) ?? [];
  }

  /** Pushes one frame stamped `stampNs` and returns what the brick applied to it. */
  async push(stampNs: bigint, exposureUs: number): Promise<Applied> {
    assert.equal(Testing.pushFrame(this.source, { buffer: image, width: WIDTH, height: HEIGHT, deviceTimestamp: stampNs, exposureUs }), true);
    let found: Applied | undefined;
    await waitUntil(() => (found = this.take().find((a) => a.stampNs === stampNs)) !== undefined, 2000, `frame at ${stampNs}`);
    return found!;
  }

  /** The same pipe from a brick built anew with `params`. */
  replace(params: object) {
    attachBrick("undistort", this.pipe, { inputs: [this.source], params });
    this.epoch = Pipe.connect(this.pipe).epoch;
    Testing.traceUndistort(this.pipe, 4096);
  }

  detach() {
    if (this.epoch === null) return;
    Pipe.disconnect(this.pipe, this.epoch);
    this.epoch = null;
    detachBrick(this.pipe);
    drop(this.pipe);
  }

  release() {
    this.detach();
    releaseSource(this.source);
  }
}

const flat = (values: number[], shape: number[]) => Object.assign(Float64Array.from(values), { shape, channels: 1 });
/** A lens without distortion: what an undistort brick without a pose port takes. */
const CAL = {
  sensor_size: { width: WIDTH, height: HEIGHT },
  camera_matrix: flat([100, 0, WIDTH / 2, 0, 100, HEIGHT / 2, 0, 0, 1], [3, 3]),
  dist_coeffs: flat([0, 0, 0, 0, 0], [1, 5]),
};

const busy = (ms: number) => {
  const until = Date.now() + ms;
  while (Date.now() < until);
};

/** The firmware window that holds `r`'s left frame, as the stream reads it. */
function windowOf(r: ExposureRecord): [bigint, bigint] {
  const eye = r.left;
  if (eye?.riseNs && eye.fallNs) return [eye.riseNs, eye.fallNs];
  return [r.triggerNs!, r.releaseNs ?? r.triggerNs! + BigInt(r.pulseUs) * 1000n];
}

/** Frames matched to a firmware exposure take the middle of its window;
 *  frames clear of every window take the camera's midpoint. */
export async function exposureMidpoints(motion: Motion, label: string, report: string[]) {
  const brick = new PoseBrick(`pose-${label}-exposed`, false);
  const unlink = motion.linkPose("L", brick.pipe);
  try {
    motion.follow("both", { volts: { x: 0, y: 0 } });
    await sleep(300);
    const records: ExposureRecord[] = [];
    motion.onExposure((r) => records.push(r));
    const PULSE = 4000, COUNT = 6;
    const id = motion.expose({ cameras: ["L"], pulseUs: PULSE, atNs: steadyNowNs() + 100_000_000n, everyUs: 20_000, count: COUNT, always: true });
    await waitUntil(() => records.filter((r) => r.requestId === id).length >= COUNT, 3000, `${COUNT} exposures`);
    motion.onExposure(null);
    const fired = records.filter((r) => r.requestId === id && r.triggerNs !== null);
    assert(fired.length >= COUNT - 1, `fired exposures: ${fired.length}`);
    let matched = 0;
    for (const r of fired) {
      const [open, close] = windowOf(r);
      const inside = await brick.push(close - 150_000n, PULSE);
      assert.equal(inside.source, "pose");
      assert(inside.exposed, `frame at ${inside.stampNs} matched the window ${open}..${close}`);
      assert.equal(inside.hostNs, open + (close - open) / 2n, "pose at the middle of the firmware window");
      const clear = await brick.push(close + 5_000_000n, PULSE);
      assert.equal(clear.source, "pose");
      assert(!clear.exposed, "a frame clear of every window is unmatched");
      assert.equal(clear.hostNs, clear.stampNs - halfExposureNs(PULSE), "pose at the camera's midpoint");
      matched++;
    }
    const unknown = await brick.push(windowOf(fired[0]!)[1] + 8_000_000n, 0);
    assert(!unknown.exposed && unknown.hostNs === unknown.stampNs, "without a known exposure, the stamp");
    report.push(`${label} pose link: ${matched} frames matched to firmware windows read at the window middle; unmatched frames at stamp - exposure/2`);
  } finally {
    unlink();
    brick.release();
  }
}

/** The checks of one linked pair of bricks during a fast scan, and the
 *  link lifetimes; `motion` is closed at the end. */
export async function poseLinkScenario(motion: Motion, label: string, report: string[]) {
  const eyes = ["L", "R"] as const;
  const bricks = eyes.map((eye) => new PoseBrick(`pose-${label}-${eye}`));
  try {
    // ---- unlinked, and linked before any program: frames pass through ----
    await sleep(100);
    for (const b of bricks) assert(b.take().every((a) => a.source === "none" && a.h === null), "unlinked frames pass through");
    const unlink = eyes.map((eye, i) => motion.linkPose(eye, bricks[i]!.pipe));
    await sleep(100);
    for (const [i, b] of bricks.entries())
      for (const a of b.take()) {
        const pose = motion.poseAt(a.hostNs)?.[i ? "right" : "left"]?.mirror;
        if (!pose) assert(a.source === "none" && a.h === null, "no pose, no homography");
      }

    // ---- a fast scan with a 200 ms event-loop stall in the middle ----
    await motion.scan("both", { shape: { kind: "ring", periodUs: 20_000, ampRad: 2 } });
    await waitUntil(() => motion.probe().lanes.every((l) => l.state === "streaming"), 3000, "scanning");
    await sleep(400);
    for (const b of bricks) b.take();
    const pushes = motion.probe().loop.inputs.input?.count ?? 0;
    await sleep(400);
    const stallFrom = steadyNowNs();
    busy(200);
    const stallTo = steadyNowNs();
    await sleep(400);
    assert.equal(motion.probe().loop.inputs.input?.count ?? 0, pushes, "no JS input to the motion stream");
    let frames = 0, stalled = 0, chain = 0, later = 0, clockUs = 0, lerp = 0, speed = 0;
    for (const [i, b] of bricks.entries()) {
      const applied = b.take();
      assert(applied.length > 200, `${eyes[i]} frames during the scan: ${applied.length}`);
      for (const a of applied) {
        assert.equal(a.source, "pose", `frame at ${a.hostNs} took its homography from the pose`);
        assert(!a.exposed && a.hostNs === a.stampNs - halfExposureNs(EXPOSURE_US), "pose at the middle of the camera's exposure");
        frames++;
        if (a.hostNs >= stallFrom && a.hostNs <= stallTo) stalled++;
        chain = Math.max(chain, maxAbs(a.h!, hostHomography(MODELS[i]!, a.volts!)));
        // The clock model has refined since the frame; read the model at the
        // controller time the brick used.
        let pose = motion.poseAt(a.hostNs)!;
        clockUs = Math.max(clockUs, Math.abs(pose.controllerUs - a.controllerUs!));
        let at = a.hostNs;
        for (let k = 0; k < 3 && Math.abs(pose.controllerUs - a.controllerUs!) > 1e-3; k++) {
          at += BigInt(Math.round((a.controllerUs! - pose.controllerUs) * 1000));
          pose = motion.poseAt(at)!;
        }
        const mirror = pose[i ? "right" : "left"]!.mirror!;
        const dt = a.controllerUs! - pose.controllerUs;
        const volts = { x: mirror.volts.x + (mirror.rate.x / 163.8375) * dt, y: mirror.volts.y + (mirror.rate.y / 163.8375) * dt };
        later = Math.max(later, maxAbs(a.h!, __steeringHomography(MODELS[i] as unknown as EyeModel, volts)!));
        speed = Math.max(speed, Math.hypot(mirror.rate.x, mirror.rate.y) / 163.8375 * 1e6);
        // What a 200 Hz sampled H would have given this frame.
        const t0 = a.hostNs - (a.hostNs % 5_000_000n);
        const h0 = __steeringHomography(MODELS[i] as unknown as EyeModel, motion.poseAt(t0)![i ? "right" : "left"]!.mirror!.volts)!;
        const h1 = __steeringHomography(MODELS[i] as unknown as EyeModel, motion.poseAt(t0 + 5_000_000n)![i ? "right" : "left"]!.mirror!.volts)!;
        const u = Number(a.hostNs - t0) / 5e6;
        lerp = Math.max(lerp, maxAbs(a.h!, h0.map((v, k) => v + (h1[k]! - v) * u)));
      }
    }
    assert(stalled >= 60, `frames inside the 200 ms stall: ${stalled}`);
    assert(chain < 1e-9, `brick H vs the host chain of its pose: ${chain}`);
    assert(clockUs < 1000, `clock refinement since the frame: ${clockUs} µs`);
    assert(later < 1e-6, `brick H vs H(poseAt(frame time)) read later: ${later}`);
    report.push(
      `${label} pose link: ${frames} frames at mirror speed up to ${speed.toFixed(0)} V/s, ${stalled} inside a 200 ms ` +
        `event-loop stall, all warped by H(pose at the frame time); |H - host chain(volts)| max ${chain.toExponential(2)}, ` +
        `|H - H(pose model at the frame's controller time)| max ${later.toExponential(2)} (clock refined by up to ${clockUs.toFixed(1)} µs since); ` +
        `a 200 Hz lerped H would be off by up to ${lerp.toFixed(2)}`,
    );

    // ---- unlink: frames pass through, never a stale H ----
    for (const u of unlink) {
      u();
      u();
    }
    const unlinkedAt = steadyNowNs();
    await sleep(100);
    for (const b of bricks) {
      const after = b.take().filter((a) => a.hostNs > unlinkedAt);
      assert(after.length > 10 && after.every((a) => a.source === "none" && a.h === null), "unlinked frames pass through");
    }

    // ---- five rounds of link and unlink ----
    const links = motion.probe().links;
    for (let round = 0; round < 5; round++) {
      const again = eyes.map((eye, i) => motion.linkPose(eye, bricks[i]!.pipe));
      assert.equal(motion.probe().links, links + 2, `round ${round}: two live pose links`);
      await sleep(60);
      for (const b of bricks) assert(b.take().some((a) => a.source === "pose"), `round ${round}: linked frames`);
      for (const u of again) u();
      assert.equal(motion.probe().links, links, `round ${round}: unlinked`);
      const at = steadyNowNs();
      await sleep(40);
      for (const b of bricks) assert(b.take().filter((a) => a.hostNs > at).every((a) => a.source === "none"), `round ${round}: pass-through`);
    }

    // ---- the brick is replaced: the link feeds the new one ----
    {
      const [brick] = bricks as [PoseBrick, PoseBrick];
      const unlinkMoved = motion.linkPose("L", brick.pipe);
      const before = Graph.report().find((row) => row.id === brick.pipe)!.epoch!;
      brick.replace({ homography: true, ringCapacity: 512 });
      assert(Graph.report().find((row) => row.id === brick.pipe)!.epoch! > before, "a new brick");
      await sleep(60);
      assert(brick.take().some((a) => a.source === "pose"), "linked frames after the replacement");
      assert.throws(() => brick.replace({ cal: CAL }), /feeds the `pose` port/);
      await sleep(60);
      assert(brick.take().some((a) => a.source === "pose"), "a refused replacement changes nothing");
      unlinkMoved();
    }

    // ---- the brick goes first ----
    const brickFirst = motion.linkPose("L", bricks[0]!.pipe);
    assert.equal(motion.probe().links, links + 1);
    bricks[0]!.detach();
    await waitUntil(() => motion.probe().links === links, 2000, "a detached brick leaves no live pose link");
    brickFirst();

    // ---- the stream goes first ----
    const streamFirst = motion.linkPose("R", bricks[1]!.pipe);
    await sleep(60);
    assert(bricks[1]!.take().some((a) => a.source === "pose"));
    motion.close();
    const closedAt = steadyNowNs();
    await sleep(60);
    const after = bricks[1]!.take().filter((a) => a.hostNs > closedAt);
    assert(after.length > 5 && after.every((a) => a.source === "none"), "a closed stream leaves the brick passing through");
    streamFirst();
    assert.throws(() => motion.linkPose("L", bricks[1]!.pipe), /closed/);
    report.push(`${label} pose link: unlink, 5 link/unlink rounds, brick-first and stream-first teardown clean`);
  } finally {
    for (const b of bricks) b.release();
  }
}
