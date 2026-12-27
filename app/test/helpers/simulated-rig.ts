// A hidden rig before a calibration target: its cameras render what the solver's
// own projection says they see, through the real detector; its mirrors, its
// platform and its display obey the capture sequence, or fail when told to.

import { Vision } from "core";
import type { TargetDetection, TargetDetectorResult } from "core/Vision";
import type { Point2d } from "core/Geometry";
import { ConnectorError } from "@lib/connector/types";
import type { Eye } from "@lib/eyes";
import { parameterNames, projection, targetAt, FULL_STEP, type RigFrame } from "@lib/rig-model";
import { POSE_SIGMA, VISIT_SIGMA } from "@lib/rig-problem";
import { toRecords, type RigRecords } from "@lib/rig-records";
import { TARGET_SHOW, type ShownTarget } from "@lib/target-display";
import { DEFAULT_DISPLAY, layoutTarget, type TargetLayout, type TargetSpec } from "@lib/target-pattern";
import type { CanvasViewer } from "@lib/telecanvas-peer";
import type { CaptureRig } from "@modules/calibrate-rig/capture-sequence";
import type { Role } from "@modules/calibrate-rig/contract";
import { TeleCanvasDisplay } from "../../electron/telecanvas-display";
import { fakeConnectors } from "./fake-connectors";
import { exposed, FOVEA_OPTICS, FRAME, normalOf, TargetScene, WIDE_OPTICS } from "./target-render";

const RAD = Math.PI / 180;
export const HALF: [number, number] = [(DEFAULT_DISPLAY.width * DEFAULT_DISPLAY.pitchMm) / 2, (DEFAULT_DISPLAY.height * DEFAULT_DISPLAY.pitchMm) / 2];

// ---- pictures --------------------------------------------------------------------

/** One picture: what stands before the camera, how bright, and the noise of each frame. */
export interface PictureJob {
  x: Float64Array;
  shown: TargetSpec;
  expected: TargetSpec;
  view: Pick<RigFrame, "camera" | "placement" | "command" | "volts">;
  pose: number[];
  error: number[];
  /** Of a dot's peak over full scale. */
  brightness: number;
  seed: number;
  frames: number;
}
export type Painter = (job: PictureJob) => Promise<TargetDetection[]>;

const scenes = new Map<string, TargetScene>();
let noise: Float32Array | null = null;

export const paint: Painter = async ({ x, shown, expected, view, pose, error, brightness, seed, frames }) => {
  const key = JSON.stringify(shown), scene = scenes.get(key) ?? new TargetScene(layoutTarget(shown));
  if (scenes.size > 2 && !scenes.has(key)) scenes.clear();
  scenes.set(key, scene);
  if (!noise) { const next = normalOf(1); noise = Float32Array.from({ length: 1 << 20 }, next); }
  const wide = view.camera === "C", optics = wide ? WIDE_OPTICS : FOVEA_OPTICS;
  const eye = projection(x, HALF, { ...view, radius: 0 }, pose, error);
  const picture = scene.picture((a, b, out) => eye.point(a, b, out), [0, 0], optics), layout = layoutTarget(expected);
  return Promise.all(Array.from({ length: frames }, (_, i) => {
    const raw = exposed(picture, brightness, optics, noise!, seed * 7919 + i * 262_139);
    return Vision.detectTarget(Object.assign(raw, { shape: [FRAME.height, FRAME.width], channels: 1 }) as never,
      { layout, pixelFormat: "BayerRG16", markerScale: wide ? 1 : 1 / 8 });
  }));
};

/** The detector's answer without a picture: every dot in the frame where the projection puts it. For tests of the sequence alone. */
export const reckon: Painter = async ({ x, shown, expected, view, pose, error, brightness, seed, frames }) => {
  const layout = layoutTarget(shown), eye = projection(x, HALF, { ...view, radius: (layout.dot * layout.pitchMm) / 2 }, pose, error), uv = new Float64Array(2);
  const see = ({ u, v }: { u: number; v: number }) => { eye.point((u - layout.width / 2) * layout.pitchMm, (v - layout.height / 2) * layout.pitchMm, uv); return [uv[0]!, uv[1]!] as const; };
  const inFrame = ([a, b]: readonly [number, number]) => a > 20 && a < FRAME.width - 20 && b > 20 && b < FRAME.height - 20;
  const dots = layout.dots.flatMap(d => { const at = see(d); return inFrame(at) ? [{ id: d.id, at }] : []; }), markers = layout.markers.filter(m => inFrame(see(m)));
  // The display point at the frame's centre, by Newton's steps from the display's centre.
  let u = layout.width / 2, v = layout.height / 2;
  for (let i = 0; i < 10; i++) {
    const [a, b] = see({ u, v }), [au, bu] = see({ u: u + 1, v }), [av, bv] = see({ u, v: v + 1 });
    const [p, q, r, s] = [au - a, av - a, bu - b, bv - b], det = p * s - q * r, dx = FRAME.width / 2 - a, dy = FRAME.height / 2 - b;
    u += (s * dx - q * dy) / det; v += (p * dy - r * dx) / det;
  }
  const fault = !dots.length ? "no_target" : shown.revision !== expected.revision && markers.some(m => m.id >= 186) ? "wrong_revision" : brightness > 0.95 ? "overexposed" : null;
  const kept = fault && fault !== "overexposed" ? [] : dots, normal = normalOf(seed);
  return Array.from({ length: frames }, () => ({
    ...FRAME, detectMs: 0, fault, revision: null, middle: fault ? null : { u, v }, misread: [], markers: markers.map(m => ({ id: m.id, corners: [] })),
    dots: {
      ids: Int32Array.from(kept, d => d.id), xy: Float64Array.from(kept.flatMap(d => d.at.map(c => c + 0.01 * normal()))), shift: new Float64Array(2 * kept.length),
      sigma: new Float32Array(kept.length).fill(0.01), peak: new Float32Array(kept.length).fill(Math.min(brightness, 1)),
    },
    counts: { predicted: dots.length, found: kept.length, missing: 0, saturated: 0, misshapen: 0 },
  }));
};

// ---- the rig ---------------------------------------------------------------------

/** What the simulation tells before each result it hands out. */
export interface Moment {
  camera: Role;
  /** Results of this camera so far. */
  index: number;
}

export interface SimulatedRig {
  rig: CaptureRig;
  fake: ReturnType<typeof fakeConnectors>;
  /** Page of the display. */
  viewer: CanvasViewer;
  changeViewer(more: Partial<CanvasViewer>): void;
  /** The page's controls stay over the canvas; otherwise the next drawing hides them. */
  coverStuck: boolean;
  /** Someone else draws the target with another revision. */
  redraw(): void;
  /** The mirror output went off, and nobody continued since. */
  halted: boolean;
  /** Joint minus command from now on, rad of pan: a lost step stays lost. */
  lost: number;
  platformFault: ConnectorError | null;
  /** Of an accessory with `steps`. */
  accessory: SimulatedAccessory | null;
  /** Homes or zeroes it elsewhere: the same angles are now this much further, degrees of pan, tilt and roll. */
  rehome(by: [number, number, number]): void;
  /** It reports its roll with the wrong sign. */
  rollFlipped: boolean;
  /** Awaited by every move before it answers. */
  settling: ((move: number) => unknown) | null;
  /** The placement that stands before the rig. */
  placement: number;
  pictures: number;
  moves: string[];
  exposures: Record<Role, { us: number; gainDb: number }>;
  closed: number;
}

/** An accessory that tells its datum, motor steps and identity, and snaps to full steps. */
export interface SimulatedAccessory {
  id: string | null;
  microsteps: number | null;
  perRev: number;
}
export const ACCESSORY: SimulatedAccessory = { id: "1209:beef/PTZ", microsteps: 16, perRev: 19_200 };

export interface SimulationOptions {
  accessory?: SimulatedAccessory;
  /** Names and values of the hidden truth, two placements or more. */
  x: Float64Array;
  /** Unknowns the calibration in force has wrong, and by how much. */
  inForce?: Record<string, number>;
  platform: boolean;
  seed?: number;
  painter?: Painter;
  before?(moment: Moment, sim: SimulatedRig): void;
}

/** The truth with its placements replaced: rx, ry, rz, x, y, z of each. */
export function placedAt(x: ArrayLike<number>, targets: readonly (readonly number[])[]): Float64Array {
  return Float64Array.from([...Array.from(x).slice(0, targetAt(0)), ...targets.flat()]);
}

/** Peak of a dot at the shortest exposure and gain 0, display at full level. */
const GLOW: Record<Role, number> = { C: 0.5, L: 0.12, R: 0.3 };

export function simulateRig({ x, inForce = {}, platform, seed = 1, painter = paint, before, accessory }: SimulationOptions): SimulatedRig {
  const names = parameterNames((x.length - targetAt(0)) / 6), wrong = x.slice(), normal = normalOf(seed);
  for (const [name, by] of Object.entries(inForce)) wrong[names.indexOf(name)]! += by;
  const records = toRecords(wrong);
  let clock = 1_000_000_000n, expected: TargetLayout | null = null, glass: TargetSpec | null = null, level = 1, revision = 0;
  let stands = { pan: 0, tilt: 0 }, joint = [0, 0, 0], datum = { count: 1, at: 1_000 }, off = [0, 0, 0], roll = 0, command: [number, number] = [0, 0], play = POSE_SIGMA.map(s => normal() * s);
  let volts: Record<Eye, Point2d> = { L: { x: 0, y: 0 }, R: { x: 0, y: 0 } }, shake: Record<Eye, number[]> = { L: [0, 0], R: [0, 0] };
  const cache = new Map<string, Promise<TargetDetection[]>>(), served = new Map<string, number>(), index: Record<Role, number> = { C: 0, L: 0, R: 0 };

  const ZERO = { heading: 0.02, pitch: -0.01, roll: 0.004 };
  const poseOf = () => ({ heading: ZERO.heading - stands.pan / 360, pitch: ZERO.pitch + stands.tilt / 360, roll: ZERO.roll + roll / 360, unit: "rev" });
  const stepsOf = ({ perRev, microsteps }: SimulatedAccessory) => [0, 1, 2].map(() => ({ counts: 0, perRev, microsteps }));
  const describe = () => ({ revision, viewers: [sim.viewer], primary: sim.viewer.visible ? sim.viewer.id : null });
  const fake = fakeConnectors({
    ...(platform && { platform: {
      async moveTo({ pan, tilt, snap }: { pan: number; tilt: number; snap?: string }) {
        if (sim.platformFault) throw sim.platformFault;
        if (snap && sim.accessory && !sim.accessory.microsteps) throw new ConnectorError("unsupported", "Full-step snapping needs the microstep setting of every joint");
        if (sim.settling) await sim.settling(sim.moves.length);
        const snapped = snap && sim.accessory;
        command = [pan * RAD, tilt * RAD];
        stands = snapped ? wholeSteps(pan, tilt) : { pan: stepped(pan), tilt: stepped(tilt) };
        roll = snapped ? 0.15 * Math.cos((Math.PI * pan) / 12 + tilt) : 0;
        joint = [(stands.pan + off[0]!) * RAD + sim.lost, (stands.tilt + off[1]!) * RAD, ((sim.rollFlipped ? -roll : roll) + off[2]!) * RAD];
        play = POSE_SIGMA.map(s => normal() * s);
        clock += 1_500_000_000n;
        sim.moves.push(`${pan.toFixed(1)},${tilt.toFixed(1)}`);
        return snapped ? { ...stands, pose: poseOf(), steps: stepsOf(snapped) } : undefined;
      },
      limits: () => ({ pan: [-45, 45], tilt: [-30, 30] }),
      describe: () => ({ kind: "pan-tilt", state: "ready", homed: true, ...stands, quaternion: [1, 0, 0, 0], joints: [0, 0, 0],
        ...(sim.accessory && { id: sim.accessory.id, datum: { ...datum }, steps: stepsOf(sim.accessory), pose: poseOf(), zero: ZERO }) }),
      stop: () => { sim.moves.push("stop"); },
    } }),
  });
  const display = new TeleCanvasDisplay({ dispatcher: fake.dispatcher, put: async () => {}, getJson: async () => null, known: () => undefined, remember() {}, onChange() {} });
  fake.connectors.onPeers(lists => { for (const list of lists) display.onList(list); });
  fake.join("telecanvas", {
    describe,
    calibration: () => ({ viewer: sim.viewer }),
    show() {
      if (!sim.viewer.visible) throw new ConnectorError("not_presented", "The page is hidden.");
      if (!sim.coverStuck) sim.viewer = { ...sim.viewer, overlay: false };
      revision++;
      clock += 60_000_000n;
      return { revision, presented: [sim.viewer.id], ms: 60 };
    },
  });
  const { invoke } = fake.connectors;
  fake.connectors.invoke = async <R>(name: string, args?: unknown, options?: never): Promise<R> => {
    const answer = await invoke<R>(name, args, options);
    if (name === TARGET_SHOW) ({ spec: glass, level } = answer as unknown as ShownTarget);
    return answer;
  };

  const lens = undistortion(records.camera);
  const steering = (eye: Eye) => {
    const { a2v, v2a } = records.steering[eye];
    return { toVolts: (a: Point2d) => cubicOf(a2v, a), toAngle: (v: Point2d) => cubicOf(v2a, v), reachVolts: 150 };
  };

  async function results(camera: Role): Promise<TargetDetection> {
    const { us, gainDb } = sim.exposures[camera], stands = camera === "C" ? null : volts[camera];
    const view = { camera, placement: sim.placement, command, volts: stands && ([stands.x, stands.y] as const) };
    const pose = [joint[0]! - command[0] + play[0]!, joint[1]! - command[1] + play[1]!, joint[2]! + play[2]!, ...play.slice(3)];
    const brightness = (GLOW[camera] * us * 60 * 10 ** (gainDb / 20) * level) / 2e6, error = camera === "C" ? [0, 0] : shake[camera];
    const job = { x, shown: glass!, expected: expected!, view, pose, error, brightness, frames: 4 }, key = JSON.stringify({ ...job, x: 0 });
    if (cache.size > 12) for (const old of [...cache.keys()].slice(0, 6)) cache.delete(old);
    if (!cache.has(key)) cache.set(key, painter({ ...job, seed: seed * 1000 + sim.pictures++ }));
    const n = served.get(key) ?? 0;
    served.set(key, n + 1);
    return (await cache.get(key)!)[n % 4]!;
  }

  const sim: SimulatedRig = {
    accessory: accessory ?? null, settling: null, rollFlipped: false,
    rehome(by) { off = off.map((v, i) => v + by[i]!); datum = { count: datum.count + 2, at: datum.at + 60_000 }; },
    fake, halted: false, lost: 0, platformFault: null, placement: 0, pictures: 0, moves: [], closed: 0, coverStuck: false,
    viewer: { id: "v1", px: { w: 3840, h: 2160 }, css: { w: 1920, h: 1080 }, mm: { w: 2 * HALF[0], h: 2 * HALF[1] }, dpr: 2, pxPerMm: 1 / (2 * DEFAULT_DISPLAY.pitchMm),
      calibrated: true, method: "ruler", visible: true, fullscreen: true },
    changeViewer(more) { sim.viewer = { ...sim.viewer, ...more }; },
    redraw() { glass = { ...glass!, revision: (glass!.revision + 1) % 16 }; revision++; },
    exposures: { C: { us: 33_333, gainDb: 0 }, L: { us: 33_333, gainDb: 0 }, R: { us: 33_333, gainDb: 0 } },
    rig: {
      baselineMm: records.rig.baselineMm,
      direction: lens,
      steering: { L: steering("L"), R: steering("R") },
      gainRange: { C: { min: 0, max: 24 }, L: { min: 0, max: 24 }, R: { min: 0, max: 24 } },
      now: () => (clock += 1_000_000n),
      setLayout(layout) { expected = layout; },
      async next(camera, after, signal) {
        signal.throwIfAborted();
        before?.({ camera, index: index[camera]++ }, sim);
        const ns = BigInt(Math.round(sim.exposures[camera].us * 500)), mid = (after > clock ? after : clock) + 2n * ns;
        const found = await results(camera);
        signal.throwIfAborted();
        clock = mid + ns > clock ? mid + ns : clock;
        return { ...found, seq: index[camera], deviceTimestamp: mid + ns, exposureMidpoint: mid } satisfies TargetDetectorResult;
      },
      async expose(camera, us, gainDb) { sim.exposures[camera] = { us, gainDb }; },
      halted: () => sim.halted,
      async point(to) {
        if (sim.halted) throw new ConnectorError("halted", "The mirror output is switched off.");
        volts = to;
        shake = { L: VISIT_SIGMA.map(s => normal() * s), R: VISIT_SIGMA.map(s => normal() * s) };
        clock += 150_000_000n;
      },
      voltsAt: eye => volts[eye],
      async close() { sim.closed++; },
    },
  };
  return sim;
}

/** Whole microsteps, degrees. */
const stepped = (angle: number) => Math.round(angle / 0.01875) * 0.01875;
/** The full-step poses of a parallel machine lie on no lattice of pan and tilt. */
const wholeSteps = (pan: number, tilt: number) => ({ pan: pan + 0.11 + 0.05 * Math.sin(5 * tilt + pan), tilt: tilt - 0.07 + 0.05 * Math.sin(3 * pan + tilt) });
/** One full motor step. */
export const LOST_STEP = FULL_STEP;

function cubicOf(rows: number[][], { x, y }: Point2d): Point2d {
  const terms = [x ** 3, x * x * y, x * y * y, y ** 3, x * x, x * y, y * y, x, y, 1], of = (row: number[]) => row.reduce((sum, c, i) => sum + c * terms[i]!, 0);
  return { x: of(rows[0]!), y: of(rows[1]!) };
}

function undistortion({ fx, fy, cx, cy, distortion: [k1, k2, p1, p2] }: RigRecords["camera"]) {
  return ({ x, y }: Point2d): Point2d => {
    const a = (x - cx) / fx, b = (y - cy) / fy;
    let u = a, v = b;
    for (let i = 0; i < 20; i++) {
      const r2 = u * u + v * v, d = 1 + r2 * (k1! + k2! * r2);
      const du = 2 * p1! * u * v + p2! * (r2 + 2 * u * u), dv = p1! * (r2 + 2 * v * v) + 2 * p2! * u * v;
      u = (a - du) / d; v = (b - dv) / d;
    }
    return { x: u, y: v };
  };
}
