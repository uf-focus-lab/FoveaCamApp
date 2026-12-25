// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { setTimeout as sleep } from "node:timers/promises";
import { Protocol } from "core/Controller";
import { errorMessage } from "@lib/util/errors";
import type { MirrorRecord } from "core/Motion";
import { defineResourceSession } from "@orchestrator/resource-session";
import { makeMat } from "@lib/mat";
import type { ControllerDisarm } from "@lib/orchestrator/contracts";
import type { ServerSession } from "@orchestrator/runtime";
import { saveToController, storedCalibrationFor } from "@orchestrator/controller-calibration";
import { report } from "@orchestrator/diagnostics";
import { read, update } from "@orchestrator/store-hub";
import { aimMirrors, type Outside } from "./aim";
import { SATURATED, spreadOfSums, type Axis, type MomentSums, type SpreadResult, type Spot } from "./analysis";
import { fitPulseClock } from "./clock";
import { BLOCK_FRAMES, calibrateDynamics, type DynamicsResult, type EyeRecords, type Record2, type RingLevel } from "./contract";
import { FrameEvidence } from "./frame-evidence";
import { cleanSpot, type FrameAnalyzer, type FrameOps, type FrameResult, type ViewSize } from "./frame-work";
import { createFrameWorkers } from "./frame-workers";
import { compareRecords, recordToVerify, recordToWrite, unresolvedAxes, type AxisChoices } from "./records";
import { openHardwareRig, rigBlock } from "./hardware-rig";
import { BASELINE_FILTER_HZ, BASELINE_SETTLE_US, CORNER_PER_SETTING, magnitude, NOMINAL_MIRROR, provisional, response,
  type PlantAxis } from "./plant";
import {
  AXES_EXPOSURES, aimPassed, aimSituation, bloomPx, mergeBloom, persistentSpots, type AimSituation, aimRoom, gainStep, aimTolerancePx, axesVisits, cellReason, ellipseOf, judgeAxes, judgePattern, judgeSight,
  judgeVerify, lockedSteps, lockSweepToPulses, smearCrossingUs, PATTERN_GOALS, patternNeedV, apexPulses, dutyWindow, type DutyWindow, rayToEdge, smearCentre, smearRoom, type SweepRoom, patternProbeV, patternProbeVisits, patternSmearVisits, patternSweep, spreadPct,
  staticDotPx, fitProbe, PROBE_STEPS, swingAmplitude, swingPulseFit, SWING_GRID_RESIDUAL, type PatternVisitRole, type PatternSweep, type SwingCheck, SWING_PERIODS, type Unresolved, STEPS, verifyLowHz, verifyVisits,
  combineFlights, medianOf, pairedSpread, spreadSdPct, VERIFY_RELEVEL_TRIES, type Paired, verifyRing, VERIFY_HZ, VERIFY_RINGS, type AimPicture, type AimView, type AxesPicture, type AxesRole, type PatternPicture,
  type PathSample, type PatternView, type Zoom, zoomAround, type Pt, type ScanCell, type StepId, type VerifyPicture, type VerifyRing, type VerifyView, type View,
} from "./procedure";
import { assertCompensatedWithin, commandMarginV, type Exposure, type ExposureSide, type Plan, type EyeTiming, type FrameAnalysis, type Rig } from "./rig";
import type { DynamicsRaster } from "./types";
import { openSimRig } from "./sim-rig";
import { aliased, coarsePeak, fineTones, fitLadder, LADDER, LADDER_MAX_V, ladderAmplitudeV, ladderBoundPx, ladderShape,
  dotWidthPx, pulseStep, toneOfReads, type LadderAxis, type LadderTone, type StreakRead, type StreakSeed } from "./resonance";
import {
  blockVisits, fitChannels, FLASHES_PER_BLOCK, LIVE_AXES, LIVE_EYES, onePulseUs, RING_EXPOSURE_US, RING_RESOLVE_RATIO, measureTones, measurementEyes, NEUTRAL, RINGS_PER_BLOCK,
  DEFAULT_LIVE_SETTINGS, studyBlocks, validateLiveSettings, type Block, type ChannelFit, type FlashObservation, type LiveEye, type LiveSettings,
  type Arc, type RingObservation, type RingTiming, type VoltagePair,
} from "./study";

const AIM_PERIOD_MS = 200;
/** Published size of a zoomed step picture and of a Scan cell, px. */
const ZOOM_WIDTH = 480, ZOOM_HEIGHT = 360;
const CELL_WIDTH = 160, CELL_HEIGHT = 120;
/** Fraction of a zoomed picture the drive's reach fills. */
const AXES_FILL = 0.6, VERIFY_FILL = 0.65, CELL_FILL = 0.6;
/** The calling thread's CPU share since the sampler's last call, %. Electron's utility process
 *  drives its loop from Chromium's message pump, so event-loop utilization reads zero there:
 *  the thread's own CPU time is the measure that holds in every host. */
export function threadLoadSampler() {
  const cpu = () => { const u = process.threadCpuUsage(); return u.user + u.system; };
  let lastCpu = cpu(), lastAt = performance.now();
  return () => {
    const nowCpu = cpu(), nowAt = performance.now();
    const pct = nowAt > lastAt ? 100 * (nowCpu - lastCpu) / 1000 / (nowAt - lastAt) : 0;
    lastCpu = nowCpu; lastAt = nowAt;
    return pct;
  };
}
/** How often the threads' load is published while running. */
const THREAD_LOAD_MS = 1000;
/** Image px per drive volt when nothing measured it yet. */
const DEFAULT_PX_PER_V = 30;
const COMMAND_PUBLISH_MS = 200;
/** Samples per side of the volts grid that outlines an eye's reach, and
 *  the wide-pixel step its local map is measured over. */
const REACH_GRID = 32, REACH_PROBE_PX = 10;
/** Pattern's clock frames count light this close to where Aim saw the LED, share of the frame's shorter side. */
const CLOCK_SPOT_SHARE = 0.1;

function convexHull(points: Pt[]): Pt[] {
  const p = [...points].sort((a, b) => a.x - b.x || a.y - b.y);
  const cross = (o: Pt, a: Pt, b: Pt) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const half = (list: Pt[]) => {
    const out: Pt[] = [];
    for (const q of list) {
      while (out.length >= 2 && cross(out[out.length - 2], out[out.length - 1], q) <= 0) out.pop();
      out.push(q);
    }
    out.pop();
    return out;
  };
  return [...half(p), ...half([...p].reverse())];
}
/** Clock flash batches Pattern flies before it reports no pulse clock. */
const CLOCK_BATCHES = 3;
/** Swing exposures per eye, levelling rounds, and the gain step down from a clipped one. */
const SWING_FRAMES = 2, SWING_ROUNDS = 6;
/** Share of the resolvable trail a block's flashes must predict before it skips its rings. */
const RING_PREDICT_MARGIN = 0.5;
/** A swing brighter than this share of full scale is levelled down toward
 *  the target: near full well a sensor compresses the bright turning points
 *  the spread weighs most. A clipped one drops SWING_CLIPPED_DB. */
const SWING_PEAK_MAX = 0.6, SWING_PEAK_TARGET = 0.4, SWING_CLIPPED_DB = 12;
type Lit = { x: number; y: number; sxx: number; syy: number; sxy: number };
type SwingWindow = { center: Pt; box: { x0: number; y0: number; x1: number; y1: number }; e: Pt; still: number; reachPx: number };
/** Margins a band spread keeps around the outermost light, along and across
 *  the sweep: wide enough for the lens's halo, the same for the still dot
 *  and the swing so the halo cancels. */
const HALO_ALONG_PX = 60, HALO_ACROSS_PX = 40;
/** A ladder still dot brighter than this share of full scale is levelled down; dimmer than `LADDER_DIM`, up. */
const LADDER_CLIP = 0.9, LADDER_DIM = 0.15;
/** A tone with less room than this under the aim limit is not flown, V. */
const LADDER_MIN_V = 0.05;
const along = (c: Lit, e: Pt) => c.sxx * e.x * e.x + 2 * c.sxy * e.x * e.y + c.syy * e.y * e.y;
/** Fraction of a ring exposure's pulses that stack on its brightest point,
 *  for the first ring gain; levelling corrects it. */
const RING_STACK = 0.15;
const RING_LEVEL_ROUNDS = 5;
/** A ring's peak, of full scale, below which its gain rises, and the level aimed at. */
const RING_PEAK = { low: 0.3, aim: 0.6 } as const;
const RING_RAISE_DB = 6, RING_LOWER_DB = 9;
/** The most arcs one ring period splits into when a whole period clips at the least gain. */
const MAX_RING_ARCS = 8;
/** Ring exposures too dim to measure before the gain rises. */
const RING_DARK_TRIES = 2;
const boundedValue = (b: MirrorRecord["x"]["q"]) => typeof b === "number" ? b : b.value;
/** Frames before a gain change shows. */
const GAIN_SETTLE_MS = 250;
const GAIN_ROUNDS = 8;
const AIM_LIMIT_MS = 180_000;
/** How far auto gain may climb above the gain Aim started with, dB: past it
 *  the sensor's own noise forms spots. */
const AIM_GAIN_HEADROOM_DB = 6;
/** Consecutive Aim checks a failure or situation must last to be shown as one. */
const AIM_STABLE_CHECKS = 3;
const STEP_LIMIT_MS = 20_000;
/** Longest a block may take to gather its exposures. */
const BLOCK_LIMIT_MS = 20_000;
/** Room a ring exposure's window leaves beyond twice the drive's reach. */
const RING_MARGIN_PX = 40;

const PREFERENCES = ["calibrate-dynamics"];

/** Stored settings that still validate over the defaults, or null. */
/** The controller's stored records after a write; null when unreadable. */
async function readBackRecords(cameras: Record<LiveEye | "C", string>) {
  try { return await storedCalibrationFor(cameras); } catch { return null; }
}

function readPreferences(stored: unknown): LiveSettings | null {
  if (!stored || typeof stored !== "object") return null;
  const merged = { ...DEFAULT_LIVE_SETTINGS, ...(stored as Partial<LiveSettings>), source: "rig" as const };
  try { validateLiveSettings(merged); return merged; } catch { return null; }
}

type Intent = { kind: "advance" } | { kind: "retry" } | { kind: "rerun"; eye: LiveEye; block: number };

const plain = (record: MirrorRecord) => record as unknown as Record2;
const medianPoint = (points: Pt[]): Pt | null => {
  if (!points.length) return null;
  const mid = (k: "x" | "y") => [...points.map(p => p[k])].sort((a, b) => a - b)[Math.floor(points.length / 2)];
  return { x: mid("x"), y: mid("y") };
};
/** Mirror amplitude over the commanded one at a sinusoid rate: the nominal
 *  mirror behind the baseline filter. */
const baselineGain = (hz: number) => magnitude(response({ ...NOMINAL_MIRROR, delayUs: 0,
  filterCornerHz: BASELINE_FILTER_HZ * CORNER_PER_SETTING }, hz));
/** Every probe offset has its frames. */
/** Every probe offset exposed PATTERN_GOALS.probe times, clean spot or not:
 *  each sweep up and down visits the ends once and the inner offsets twice. */
const probeComplete = (tries: number[]) => tries.length >= PATTERN_GOALS.probe * PROBE_STEPS.length / 2 + PROBE_STEPS.length / 2;

/** Streak crops of one axis, cropped to the box their light shares and
 *  stretched on one range: a longer swing reads longer and as bright. */
export function streakThumbs(crops: readonly Uint16Array[], width: number, height: number) {
  const floors = crops.map(raw => Uint16Array.from(raw).sort()[raw.length >> 1]);
  const top = Math.max(1, ...crops.map((raw, k) => raw.reduce((m, v) => Math.max(m, v - floors[k]), 0)));
  let x0 = width, x1 = -1, y0 = height, y1 = -1;
  for (const [k, raw] of crops.entries()) for (let y = 0; y < height; y++) for (let x = 0; x < width; x++)
    if (raw[y * width + x] - floors[k] > THUMB_LIGHT_SHARE * top) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
  if (x1 < 0) { x0 = 0; y0 = 0; x1 = width - 1; y1 = height - 1; }
  // Square around the light, padded, inside the crop.
  const side = Math.min(Math.max(width, height), Math.max(THUMB_MIN_PX, x1 - x0 + 1, y1 - y0 + 1) + 2 * THUMB_PAD_PX);
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
  const w = Math.min(width, side), h = Math.min(height, side);
  const left = Math.max(0, Math.min(width - w, Math.round(cx - w / 2))), up = Math.max(0, Math.min(height - h, Math.round(cy - h / 2)));
  return crops.map((raw, k) => {
    const bytes = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const v = (raw[(up + y) * width + left + x] - floors[k]) / top;
      bytes[y * w + x] = Math.round(255 * Math.sqrt(Math.max(0, Math.min(1, v))));
    }
    return makeMat(bytes, [h, w], 1);
  });
}
/** Light above this share of the brightest streak's peak sets the thumbnails' box. */
const THUMB_LIGHT_SHARE = 0.15;
const THUMB_PAD_PX = 3, THUMB_MIN_PX = 9;

/** What a frame lost before it was read shows. */
const NO_ANALYSIS: FrameAnalysis = { spots: [], brightest: 0, faint: null, noise: { median: 0, sigma: 1 }, spread: null,
  spreadInvalid: "Frame overwritten before it was read" };
/** Each view's crop and scale on this thread; the evidence images live with the frame workers. */
type ViewImages = Pick<FrameEvidence, "crop" | "scale">;

/** The mirror record of one eye from its fitted axes. Gain comes from the
 *  steering fit, else the stored record; limits from the stored record. */
function measuredRecord(eye: LiveEye, channels: ChannelFit[], rig: Rig, profileHz: [number, number],
                        failed: Partial<Record<"x" | "y", string>> = {}): { record: MirrorRecord | null; missing: string | null } {
  const stored = rig.stored[eye];
  const channel = (a: "x" | "y") => channels.find(c => c.eye === eye && c.axis === a);
  // An axis whose ladder failed stays as stored; with nothing stored the eye has no record.
  const unfitted = (["x", "y"] as const).filter(a => !channel(a));
  if (unfitted.some(a => !(failed[a] && stored))) {
    const lost = unfitted.filter(a => failed[a]);
    return { record: null, missing: lost.length ? `ladder failed on ${lost.map(a => a.toUpperCase()).join(", ")} with nothing stored` : null };
  }
  const gain = (axis: "x" | "y") => rig.steeringGain(eye, axis) ?? stored?.[axis].gainRadPerVolt;
  const gx = gain("x"), gy = gain("y");
  if (gx === undefined || gy === undefined) return { record: null, missing: "needs a steering calibration or a stored record for the gain" };
  const voltageLimit = stored?.voltageLimit ?? rig.voltageLimit;
  const axis = (a: "x" | "y", g: typeof gx) => {
    const fit = channel(a);
    if (!fit) return { ...stored![a] };
    return { resonanceHz: fit.resonanceHz, q: fit.q, gainRadPerVolt: g, delayUs: fit.delayUs,
      tiltLimitRad: stored?.[a].tiltLimitRad ?? (typeof g === "number" ? g : g.value) * voltageLimit };
  };
  return { missing: null, record: {
    x: axis("x", gx), y: axis("y", gy),
    filter: { model: "bessel5", measuredHz: BASELINE_FILTER_HZ, profileHz, cornerPerSetting: CORNER_PER_SETTING },
    voltageLimit,
    slewVoltsPerMs: stored?.slewVoltsPerMs ?? Protocol.Limits.SLEW_D_PER_MS / Protocol.Limits.D_PER_VOLT,
  } };
}

/** How often the rig is looked for while no run holds it. */
const RIG_LOOK_MS = 2000;

type Run = { abort: AbortController; promise: Promise<void>; intents: Intent[]; wake: (() => void) | null };

export default function calibrateDynamicsSession(openSim: (settings: LiveSettings) => Promise<Rig> = settings =>
                                                   openSimRig(settings, { fault: settings.simFault, paceMs: 2 }),
                                                 frameWork: (views: Record<View, ViewSize>) => FrameAnalyzer = createFrameWorkers) {
  return defineResourceSession("calibrate-dynamics", calibrateDynamics, s => {
    let available = false;
    let fault = false;
    let run: Run | undefined;
    let steps = lockedSteps();
    let step: StepId | null = null;
    let busy = false;
    let result: DynamicsResult | null = null;
    let choices: AxisChoices = {};
    /** The records the last Verify flew, and whether they passed. */
    let flown: { records: Partial<Record<LiveEye, Record2>>; passed: boolean } | null = null;
    /** A new run keeps the stored records in view until the rig reads them again. */
    const reset = (keepStored = false) => s.resetTelemetry((["preparedAt", "phase", "message", "settings", "rig", "stored", "steps", "step",
      "busy", "aim", "pattern", "axes", "blocks", "cells", "tones", "result", "verify", "saved", "command", "ringLevels", "resonance",
      "resonanceThumbs", "cut", "choices", "flown", "threadLoad"] as const).filter(key => !(keepStored && key === "stored")));

    /** Whether the current choices fly exactly the records Verify flew. */
    const flownStands = () => !!flown && !!result && Object.entries(flown.records).every(([eye, record]) => {
      const r = result!.records[eye as LiveEye];
      if (!r?.measured || !r.axes) return false;
      const now = recordToVerify(r.stored as MirrorRecord | null, r.measured as unknown as MirrorRecord, r.axes, choices[eye as LiveEye]);
      return JSON.stringify(now) === JSON.stringify(record);
    });

    const mark = (id: StepId, state: typeof steps[StepId]) => {
      steps = { ...steps, [id]: state };
      s.telemetry({ steps });
    };
    const enter = (id: StepId) => {
      step = id;
      busy = true;
      steps = { ...steps, [id]: "active" };
      flown = null;
      s.telemetry({ command: null, flown: null });
      if (id === "fit") s.telemetry({ choices: choices = {} });
      for (const later of STEPS.slice(STEPS.indexOf(id) + 1)) steps[later] = "locked";
      s.telemetry({ step, busy, steps, message: "" });
    };

    /** The operator's next intent; `signal` (the run's, or a controller cut) ends the wait. */
    async function nextIntent(task: Run, signal: AbortSignal): Promise<Intent> {
      while (!task.intents.length) {
        signal.throwIfAborted();
        await new Promise<void>((resolve, reject) => {
          const abort = () => reject(signal.reason);
          task.wake = () => { signal.removeEventListener("abort", abort); resolve(); };
          signal.addEventListener("abort", abort, { once: true });
        });
        task.wake = null;
      }
      return task.intents.shift()!;
    }

    async function execute(settings: LiveSettings, task: Run) {
      const { signal } = task.abort;
      const eyes = measurementEyes(settings.eye);
      let rig: Rig | null = null;
      let work: FrameAnalyzer | null = null;
      let loadTimer: ReturnType<typeof setInterval> | undefined;
      let message = "";
      try {
        rig = settings.source === "sim" ? await openSim(settings) : await openHardwareRig(settings, signal,
          identity => s.telemetry({ rig: identity }));
        const opened = rig;
        s.telemetry({ phase: "running", rig: { ...opened.identity },
          stored: opened.stored.L && opened.stored.R ? { L: plain(opened.stored.L), R: plain(opened.stored.R) } : null });
        const images: Record<View, ViewImages> = Object.fromEntries((["L", "R", "C"] as const).map(view =>
          [view, new FrameEvidence(opened.size[view].width, opened.size[view].height, opened.size[view].max)])) as
          Record<View, FrameEvidence>;
        work = frameWork({ L: opened.size.L, R: opened.size.R, C: opened.size.C });
        const analyzer = work;
        const mainLoad = threadLoadSampler();
        analyzer.load?.();
        loadTimer = setInterval(() => {
          s.telemetry({ threadLoad: { mainPct: mainLoad(), workersPct: (analyzer.load?.() ?? []).map(u => 100 * u) } });
        }, THREAD_LOAD_MS);
        // A controller cut ends the step in hand, or the wait for the operator, at once.
        const live = AbortSignal.any([signal, opened.cut]);
        const procedure = new Procedure(opened, settings, eyes, images, work, live, s, () => choices);
        let lastCommand = 0;
        opened.watchCommand(peakV => {
          if (performance.now() - lastCommand < COMMAND_PUBLISH_MS) return;
          lastCommand = performance.now();
          s.telemetry({ command: { peakV, limitV: opened.envelopeV, over: Math.max(peakV.L, peakV.R) > opened.envelopeV } });
        });
        let pose = await procedure.aim(task, () => {
          if (task.intents[0]?.kind === "retry") { task.intents.shift(); return "retry"; }
          if (task.intents[0]?.kind === "advance") { task.intents.shift(); return "advance"; }
        }, (state, measuring) => {
          if (busy !== measuring) s.telemetry({ busy: busy = measuring });
          if (steps.aim !== state) mark("aim", state);
        });
        mark("aim", "passed");
        busy = true;
        s.telemetry({ busy });
        const timing = await opened.arm(live);
        procedure.prepare(pose, timing);
        let current: StepId = "pattern";
        let only: { eye: LiveEye; block: number } | undefined;
        for (;;) {
          enter(current);
          let passed = false;
          try {
            passed = await procedure.run(current, only);
          } catch (error) {
            if (live.aborted) throw live.reason ?? error;
            s.telemetry({ message: errorMessage(error) });
          }
          result = procedure.result;
          busy = false;
          if (current === "verify" && procedure.flown) {
            flown = { records: procedure.flown, passed };
            s.telemetry({ flown: procedure.flown });
          }
          mark(current, passed ? "passed" : "failed");
          s.telemetry({ busy });
          const intent = await nextIntent(task, live);
          only = intent.kind === "rerun" ? { eye: intent.eye, block: intent.block } : undefined;
          current = intent.kind === "advance" ? STEPS[STEPS.indexOf(current) + 1] : intent.kind === "rerun" ? "scan" : current;
          pose = procedure.pose;
        }
      } catch (caught) {
        // Whatever a cut interrupted, the cut is the cause.
        const error = rig?.cut.aborted && !signal.aborted ? rig.cut.reason : caught;
        if (!signal.aborted || !(error instanceof Error) || error.name !== "AbortError") message = errorMessage(error);
        const cut = (error as { cut?: ControllerDisarm }).cut;
        // Aim's last picture stays, muted by the cut it shows beside.
        if (cut) s.telemetry({ cut });
        // Aim reads passed while it still steers: a cut fails it like any step in hand. A measured pass stands.
        if (!signal.aborted && step && (steps[step] === "active" || (step === "aim" && steps[step] === "passed"))) mark(step, "failed");
      } finally {
        busy = false;
        clearInterval(loadTimer);
        work?.close();
        if (rig) {
          s.telemetry({ phase: "restoring", busy });
          try { await rig.close(); }
          catch (error) {
            fault = true;
            message = errorMessage(error);
          }
        }
        s.telemetry({ phase: fault ? "fault" : "idle", busy, message, result });
      }
    }

    async function stop() {
      const task = run;
      task?.abort.abort();
      await task?.promise;
    }

    function push(intent: Intent) {
      if (!run) throw new Error("Prepare the rig first");
      if (busy) throw new Error("Wait for the step to finish");
      run.intents.push(intent);
      run.wake?.();
    }

    let looking = false;
    async function lookForRig(): Promise<void> {
      if (run || looking) return;
      looking = true;
      try {
        const blocked = await rigBlock();
        if (available && !run) s.telemetry({ blocked });
      } catch (error) {
        if (available) s.telemetry({ blocked: { code: "not_ready", message: errorMessage(error) } });
      } finally {
        looking = false;
      }
    }

    function remember(settings: LiveSettings) {
      const { source: _source, simFault: _fault, ...kept } = settings;
      s.telemetry({ preferred: { ...kept } });
      void update(PREFERENCES, kept).catch(error =>
        report("calibrate-dynamics", "Settings could not be saved: " + errorMessage(error), "warning"));
    }

    return {
      activate(scope) {
        available = true;
        fault = false;
        void read(PREFERENCES, null).then(stored => {
          const preferred = readPreferences(stored);
          if (preferred) s.telemetry({ preferred });
        }).catch(() => {});
        void lookForRig();
        const timer = setInterval(() => void lookForRig(), RIG_LOOK_MS);
        scope.defer(async () => {
          clearInterval(timer);
          available = false;
          await stop();
        });
      },
      idle() {
        reset();
        s.resetTelemetry(["blocked"]);
      },
      busy: () => run ? "mirror calibration in progress" : null,
      commands: {
        prepare(settings) {
          if (!available || run || fault) throw new Error("Mirror calibration is unavailable");
          validateLiveSettings(settings);
          remember(settings);
          reset(true);
          steps = lockedSteps();
          step = "aim";
          result = null;
          choices = {};
          flown = null;
          steps.aim = "active";
          s.telemetry({ preparedAt: Date.now(), phase: "preparing", settings: { ...settings }, steps, step, busy: true,
            blocks: studyBlocks(settings) });
          const task: Run = { abort: new AbortController(), promise: Promise.resolve(), intents: [], wake: null };
          run = task;
          task.promise = execute({ ...settings }, task).finally(() => { if (run === task) run = undefined; });
        },
        remember(settings) {
          if (run) return;
          validateLiveSettings(settings);
          remember(settings);
        },
        advance() {
          if (!step || steps[step] !== "passed" || step === "verify") throw new Error("The current step has not passed");
          push({ kind: "advance" });
        },
        retry() {
          if (!step) throw new Error("Prepare the rig first");
          push({ kind: "retry" });
        },
        rerun({ eye, block }) {
          if (step !== "scan" && step !== "fit") throw new Error("Scan cells rerun during Scan or Fit");
          push({ kind: "rerun", eye, block });
        },
        rearmed() {
          if (run) throw new Error("A run holds the rig");
          s.telemetry({ cut: null, message: "" });
        },
        choose({ eye, axis, choice }) {
          if (!run) throw new Error("No run holds the rig: the answers stand as they were");
          if (busy) throw new Error("Wait for the step to finish");
          if (result?.records[eye]?.axes?.[axis].verdict !== "conflicts") throw new Error(`${eye} ${axis.toUpperCase()} does not conflict`);
          choices = { ...choices, [eye]: { ...choices[eye], [axis]: choice } };
          s.telemetry({ choices });
          if (!flown?.passed) return;
          const stands = flownStands();
          if (steps.verify === "passed" && !stands) {
            mark("verify", "active");
            s.telemetry({ message: "" });
          } else if (steps.verify === "active" && stands) {
            mark("verify", "passed");
            s.telemetry({ message: "" });
          }
        },
        stop,
        async save({ eyes, provisional: anyway }) {
          const current = result;
          if (!current) throw new Error("No measurement to save");
          if (current.settings.source === "sim") throw new Error("A simulated run is not saved");
          const verified = steps.verify === "passed" && flownStands();
          if (!verified && !(anyway && steps.fit === "passed")) throw new Error("Verify the records before saving");
          if (verified) for (const eye of eyes) {
            if (current.records[eye]?.measured && !flown?.records[eye]) throw new Error(`Verify did not fly ${eye}`);
          }
          const picked = eyes.flatMap(eye => {
            const records = current.records[eye];
            if (!records?.measured || !records.axes) return [];
            const open = unresolvedAxes(records.axes, choices?.[eye]);
            if (open.length) throw new Error(`Choose Keep or Replace for ${eye} ${open.map(a => a.toUpperCase()).join(", ")}`);
            const record = recordToWrite(records.stored as unknown as MirrorRecord | null, records.measured as unknown as MirrorRecord,
              records.axes, choices?.[eye]);
            return record ? [{ kind: "mirror" as const, role: eye, camera: current.rig.cameraSerials[eye], record }] : [];
          });
          if (!picked.length) throw new Error("Nothing to write: the stored records stand");
          // The procedure is done: release the rig so the write is not deferred behind live drivers.
          await stop();
          const before = Object.fromEntries(picked.flatMap(p => {
            const stored = current.records[p.role]?.stored;
            return stored ? [[p.role, stored]] : [];
          })) as Partial<Record<LiveEye, Record2>>;
          const state = await saveToController(picked);
          // The table shows what the controller holds now, not what was sent.
          const back = state === "saved" ? await readBackRecords(current.rig.cameraSerials) : null;
          const stored = back?.mirror ? { L: plain(back.mirror[0]), R: plain(back.mirror[1]) } : null;
          s.telemetry({ saved: { at: Date.now(), state, provisional: !verified, before, readBack: !!stored },
            ...(stored ? { stored } : {}) });
        },
      },
    };
  });
}

type Telemetry = Pick<ServerSession<typeof calibrateDynamics>, "telemetry" | "frame">;

/** The six measured steps on one leased rig. Each step publishes its
 *  picture and returns whether it passed. */
class Procedure {
  pose: VoltagePair = NEUTRAL;
  result: DynamicsResult | null = null;
  private timing!: Record<LiveEye, EyeTiming>;
  private hz: number;
  private readonly blocks: Block[];
  private cells: ScanCell[] = [];
  private flashes: FlashObservation[] = [];
  private rings: RingObservation[] = [];
  /** Each eye's spot at the aim and its pixels per drive volt, from Axes. */
  private trail: Partial<Record<LiveEye, { rest: Pt; pxPerV: { x: Pt; y: Pt } }>> = {};
  /** Where each fovea saw the LED when Aim passed. */
  private aimSpot: Partial<Record<LiveEye, Pt>> = {};
  /** The aim spot and image px per volt Pattern's probes measured. */
  private probe: Partial<Record<LiveEye, { spot: Pt; pxPerV: number }>> = {};
  /** The wide reach under this run's aim limit, once computed. */
  private reach: Partial<Record<LiveEye, Pt[]>> | null | undefined = undefined;
  /** The gain Aim chose for one pulse: flashes and the still dot use it. */
  private flashGain: Record<LiveEye, number> | null = null;
  /** The gain and exposure ring exposures use, levelled so a ring's
   *  stacked pulses stay below full scale. */
  private ringGain: Partial<Record<LiveEye, number>> = {};
  private ringUs: Record<LiveEye, number> = { L: RING_EXPOSURE_US, R: RING_EXPOSURE_US };
  private ringArcs: Record<LiveEye, number> = { L: 1, R: 1 };
  /** The arc length that last left a ring unclipped at the least gain, µs. */
  private ringArcUs: Record<LiveEye, number | null> = { L: null, R: null };
  private ringLevels: RingLevel[] = [];
  /** The resonance ladder per eye and axis, Response study only. */
  private ladder: LadderAxis[] = [];
  /** The tone each published streak thumbnail shows, per eye and axis. */
  private ladderThumbs: Record<string, (number | null)[]> = {};
  /** The records the last Verify flew per measured eye. */
  flown: Partial<Record<LiveEye, Record2>> | null = null;

  constructor(private readonly rig: Rig, private readonly settings: LiveSettings, private readonly eyes: readonly LiveEye[],
              private readonly images: Record<View, ViewImages>, private readonly work: FrameAnalyzer,
              private readonly signal: AbortSignal, private readonly s: Telemetry,
              private readonly choices: () => AxisChoices = () => ({})) {
    this.hz = settings.hz;
    this.blocks = studyBlocks(settings);
    if (this.blocks.length > BLOCK_FRAMES) throw new Error("Study has more blocks than thumbnails");
  }

  prepare(pose: VoltagePair, timing: Record<LiveEye, EyeTiming>) {
    this.pose = pose;
    this.timing = timing;
  }

  run(step: StepId, only?: { eye: LiveEye; block: number }) {
    switch (step) {
      case "pattern": return this.pattern();
      case "axes": return this.axes();
      case "scan": return this.scan(only);
      case "fit": return Promise.resolve(this.fit());
      case "verify": return this.verify();
      default: throw new Error("Aim runs before the procedure");
    }
  }

  private get center(): Record<LiveEye, Pt> {
    return { L: this.pose.left, R: this.pose.right };
  }

  /** Held visits: the controller opens them only once the mirror holds its target. */
  private get readout() {
    return { L: this.timing.L.readoutUs, R: this.timing.R.readoutUs };
  }

  /** Shaped visits also wait out the baseline filter. */
  private get settle() {
    return { L: Math.max(this.timing.L.readoutUs, BASELINE_SETTLE_US), R: Math.max(this.timing.R.readoutUs, BASELINE_SETTLE_US) };
  }

  /** Camera timing whose readout also waits out the baseline filter. */
  private get settledTiming() {
    const settle = this.settle;
    return { L: { ...this.timing.L, readoutUs: settle.L }, R: { ...this.timing.R, readoutUs: settle.R } };
  }

  private scale(eye: View) {
    return this.images[eye].scale;
  }

  /** Exposes `plan`; each frame's image work, `ops` of its role, runs on the
   *  frame workers before `handle` sees the result. A role without ops is skipped. */
  private expose<R extends { eye: LiveEye }>(plan: Plan<R>, ops: (role: R) => Omit<FrameOps, "thresholdPct"> | null,
                                             handle: (exposure: Exposure<R>, result: FrameResult & { analysis: FrameAnalysis },
                                                      raster: DynamicsRaster | null) => void | Promise<void>,
                                             done: () => boolean, limitMs: number) {
    return this.rig.expose(plan, async exposure => {
      const asked = ops(exposure.role);
      if (!asked) return;
      const raster = exposure.raster();
      const result = raster ? await this.work.run(exposure.role.eye, raster, { thresholdPct: this.settings.thresholdPct, ...asked }) : {};
      await handle(exposure, { ...result, analysis: result.analysis ?? NO_ANALYSIS }, raster);
    }, done, this.signal, limitMs);
  }

  /** Folds a frame into its view's evidence images, off this thread. */
  private async observe(eye: View, raster: DynamicsRaster, kind: NonNullable<FrameOps["evidence"]>) {
    await this.work.run(eye, raster, { thresholdPct: this.settings.thresholdPct, evidence: kind });
  }

  private async publishEvidence(name: string, eye: View, ...which: Parameters<FrameAnalyzer["frame"]>[1][]) {
    for (const w of which) {
      const frame = await this.work.frame(eye, w);
      if (frame) { this.s.frame(name, frame, { tCapture: Date.now() }); return true; }
    }
    return false;
  }

  /** Live until the operator advances: each view against its tolerance ring. */
  async aim(task: { abort: AbortController }, intent: () => "retry" | "advance" | undefined,
            report: (state: "active" | "passed" | "failed", measuring: boolean) => void): Promise<VoltagePair> {
    const { rig, settings, eyes, signal, s } = this;
    const auto = settings.autoAlign !== false;
    const autoGain = settings.autoGain !== false;
    const picture: AimPicture = { views: {}, pose: null, search: null, limitV: rig.envelopeV, gainDb: {}, wideDetail: null,
      room: {}, situation: null, wideReach: auto ? this.wideReach() : null };
    let situationSeen: { situation: AimSituation | null; count: number } = { situation: null, count: 0 };
    const publish = () => {
      const seen = aimSituation(picture, eyes, auto && picture.views.C !== undefined);
      situationSeen = seen === situationSeen.situation ? { situation: seen, count: situationSeen.count + 1 } : { situation: seen, count: 1 };
      if (seen === null || situationSeen.count >= AIM_STABLE_CHECKS) picture.situation = seen;
      for (const eye of eyes) {
        picture.gainDb[eye] = rig.gainDb[eye];
        if (picture.pose) picture.room[eye] = aimRoom(picture.pose[eye === "L" ? "left" : "right"], rig.envelopeV, settings.amplitudeV);
      }
      s.telemetry({ aim: { ...picture, views: { ...picture.views }, gainDb: { ...picture.gainDb }, room: { ...picture.room } } });
    };
    const seenSpots: Partial<Record<LiveEye, Pt[]>> = {};
    const sample = async (eye: LiveEye, fresh = false): Promise<AimView | undefined> => {
      const raster = rig.preview(eye);
      if (!raster) return fresh ? undefined : picture.views[eye];
      const { width, height } = rig.size[eye];
      const { analysis } = await this.work.run(eye, raster, { thresholdPct: settings.thresholdPct, frame: true, evidence: "alignment" });
      if (!analysis) return picture.views[eye];
      const spots = persistentSpots(mergeBloom(analysis.spots, bloomPx({ width, height })), seenSpots[eye]);
      seenSpots[eye] = analysis.spots.map(sp => ({ x: sp.x, y: sp.y }));
      const view = judgeSight({ ...analysis, spots }, raster.max, { width, height, scale: this.scale(eye) },
        aimTolerancePx(width, height, auto), fresh ? undefined : picture.views[eye]);
      await this.publishEvidence("aim" + eye, eye, "alignmentFrame");
      return view;
    };
    const tuned: Partial<Record<LiveEye, number>> = {};
    const ceiling = Object.fromEntries(eyes.map(eye => [eye, Math.min(rig.gainRange[eye].max, rig.gainDb[eye] + AIM_GAIN_HEADROOM_DB)])) as
      Record<LiveEye, number>;
    /** One gain step toward an unclipped spot well above the noise. */
    const tune = async (eye: LiveEye, view: AimView | undefined) => {
      if (!autoGain || !view || performance.now() < (tuned[eye] ?? 0)) return false;
      const step = gainStep(view);
      const range = rig.gainRange[eye], now = rig.gainDb[eye];
      const to = Math.min(range.max, ceiling[eye], Math.max(range.min, now + step));
      if (!step || Math.abs(to - now) < 0.1) return false;
      await rig.setGain(eye, to);
      tuned[eye] = performance.now() + GAIN_SETTLE_MS;
      picture.views[eye] = undefined;
      return true;
    };
    /** Keeps the fovea views live while the rig searches or steers. */
    const live = async <T>(work: Promise<T>): Promise<T> => {
      let pending = true;
      const settled = work.finally(() => { pending = false; });
      // A sample that throws first leaves the work running: its rejection is never unhandled.
      settled.catch(() => {});
      while (pending) {
        for (const eye of eyes) {
          const view = await sample(eye);
          if (view) picture.views[eye] = view;
        }
        publish();
        await Promise.race([settled.catch(() => {}), sleep(100, undefined, { signal })]);
      }
      return settled;
    };
    const hold = async (pose: VoltagePair) => {
      picture.pose = pose;
      publish();
      await live(rig.hold(pose, signal));
    };
    /** Short gain search at the current pose: a dim or clipped spot gets
     *  its gain before the pose is judged. */
    const level = async () => {
      for (let round = 0; round < GAIN_ROUNDS; round++) {
        rig.resetPreview();
        await sleep(70, undefined, { signal });
        let changed = false;
        for (const eye of eyes) {
          const view = await sample(eye, true);
          if (view) picture.views[eye] = view;
          changed = await tune(eye, view) || changed;
        }
        publish();
        if (!changed) return;
        await sleep(GAIN_SETTLE_MS, undefined, { signal });
      }
    };
    const align = async (): Promise<VoltagePair> => {
      report("active", true);
      picture.search = null;
      picture.unaimed = [];
      delete picture.needs;
      await hold(NEUTRAL);
      await level();
      if (!auto) return NEUTRAL;
      picture.search = "searching";
      const wide = await live(rig.locateWide(signal));
      const { width, height } = rig.size.C;
      // Flicker spots around one source are its bloom: one LED.
      const sources = mergeBloom(wide.candidates, bloomPx({ width, height }));
      const single = !wide.spot && wide.rejection === "multiple" && sources.length === 1 ? sources[0] : null;
      if (single) Object.assign(wide, { spot: { ...single, peak: 0 }, rejection: null });
      picture.views.C = { width, height, scale: this.scale("C"), tolerancePx: null, spot: wide.spot && { x: wide.spot.x, y: wide.spot.y },
        candidates: single ? [] : sources, faint: null, level: null, edge: null, rejection: wide.rejection, inside: !!wide.spot,
        stable: wide.spot ? 1 : 0 };
      picture.wideReach = this.wideReach();
      picture.wideDetail = wide.detail || null;
      if (wide.raster) {
        await this.observe("C", wide.raster, "alignment");
        await this.publishEvidence("aimC", "C", "alignmentFrame");
      }
      publish();
      if (!wide.spot) {
        picture.search = null;
        if (wide.message) s.telemetry({ message: wide.message });
        publish();
        return NEUTRAL;
      }
      const found = await aimMirrors(rig, wide.spot, settings, rig.baselineMm, async target => {
        await hold(target);
        await sleep(100, undefined, { signal });
        await level();
        rig.resetPreview();
        const views: Partial<Record<LiveEye, AimView>> = {};
        for (let attempt = 0; attempt < 3; attempt++) {
          await sleep(70, undefined, { signal });
          for (const eye of eyes) {
            const view = await sample(eye, true);
            if (view) views[eye] = picture.views[eye] = view;
          }
          publish();
          if (eyes.every(eye => views[eye]?.spot)) break;
        }
        return views;
      });
      picture.search = found.search;
      picture.needs = found.needs;
      picture.unaimed = found.unaimed;
      // An eye that can reach stays aimed when another cannot.
      await hold(found.pose);
      return found.pose;
    };
    const restart = async () => {
      this.pose = await align();
      picture.pose = this.pose;
      rig.resetPreview();
    };
    try {
      await restart();
    } catch (error) {
      await rig.hold(NEUTRAL, AbortSignal.timeout(3_000)).catch(() => {});
      throw error;
    }
    const deadline = performance.now() + AIM_LIMIT_MS;
    // Next is only accepted while Aim reads passed; a frame that flickers
    // afterwards holds it until Aim passes again, it never drops it.
    let advancing = false;
    let failing = 0;
    for (;;) {
      signal.throwIfAborted();
      if (performance.now() > deadline) throw new Error("Aim timed out. Prepare the rig again.");
      let tuning = false;
      for (const eye of eyes) {
        const view = await sample(eye);
        if (view) picture.views[eye] = view;
      }
      // A passed Aim keeps its gain: a gain step would reset the views it passed on.
      if (!aimPassed(picture, eyes, auto)) for (const eye of eyes) tuning = await tune(eye, picture.views[eye]) || tuning;
      tuning ||= eyes.some(eye => performance.now() < (tuned[eye] ?? 0));
      publish();
      const passed = aimPassed(picture, eyes, auto);
      const failedNow = eyes.some(eye => picture.views[eye]?.rejection) || picture.situation !== null ||
        (auto && (!picture.views.C?.spot || picture.search === "not-found" || picture.search === "outside-limit"));
      failing = failedNow && !tuning ? failing + 1 : 0;
      report(passed ? "passed" : failing >= AIM_STABLE_CHECKS ? "failed" : "active", false);
      const next = intent();
      if (next === "advance") advancing = true;
      if (advancing && passed) {
        for (const eye of eyes) if (picture.views[eye]?.spot) this.aimSpot[eye] = { ...picture.views[eye]!.spot! };
        return this.pose;
      }
      if (next === "retry") { advancing = false; await restart(); }
      await sleep(AIM_PERIOD_MS, undefined, { signal });
    }
  }

  private async pattern() {
    const { rig, settings, eyes, signal, s } = this;
    const probeV = { L: patternProbeV(this.center.L, rig.envelopeV, settings.amplitudeV),
      R: patternProbeV(this.center.R, rig.envelopeV, settings.amplitudeV) };
    type Got = { points: { offsetV: number; spot: Spot }[]; tries: number[]; smears: number;
      smear: { spots: Spot[]; riseUs: number; fallUs: number; mirror: PathSample[]; pixels: Uint16Array } | null; clock: number };
    const got = Object.fromEntries(eyes.map(eye => [eye, { points: [], tries: [], smears: 0, smear: null, clock: 0 } as Got])) as Record<LiveEye, Got>;
    const stillBand = Object.fromEntries(eyes.map(eye => [eye, [] as Lit[]])) as Record<LiveEye, Lit[]>;
    const clockRows: { riseUs: number; fallUs: number; lit: boolean }[] = [];
    const opsOf = ({ eye, role }: PatternVisitRole): Omit<FrameOps, "thresholdPct"> | null => {
      if (role === "low" || role === "high" || role === "step") return { frame: true, stillBand: { along: HALO_ALONG_PX, across: HALO_ACROSS_PX } };
      if (role !== "swing") return { frame: true };
      const w = swingWindow[eye];
      return w ? { band: w.box, profile: { center: w.center, e: w.e, reach: w.reachPx, across: HALO_ACROSS_PX, background: "band" } } : null;
    };
    const handle = ({ role: { eye, role, offsetV }, side: exposure }: Exposure<PatternVisitRole>, result: FrameResult & { analysis: FrameAnalysis },
                    frame: DynamicsRaster | null) => {
      const g = got[eye], { analysis } = result;
      if (role === "low" || role === "high" || role === "step") {
        g.tries.push(offsetV!);
        const spot = cleanSpot(analysis.spots);
        if (!spot) return;
        g.points.push({ offsetV: offsetV!, spot });
        const still = result.stillBand?.spread;
        if (still) stillBand[eye].push(still);
      } else if (role === "swing") {
        const w = swingWindow[eye];
        if (!w || !frame || (swingSeen[eye] = (swingSeen[eye] ?? 0) + 1) === 1) return;
        const lit = result.band!;
        if (lit.invalid === SATURATED) swingClipped.add(eye);
        else if (lit.spread) {
          swingLit[eye]!.push({ along: along(lit.spread, w.e), center: lit.spread, side: exposure, peak: lit.peak! / frame.max });
          const sum = swingProfiles[eye], profile = result.profile!;
          if (sum) for (let i = 0; i < sum.length; i++) sum[i] += profile[i];
          else swingProfiles[eye] = profile;
        }
      } else if (role === "smear") {
        // The smear keeps the flash gain: levelling the swing must not dim its dots.
        if (!frame || !analysis.spots.length || (flashGainDb[eye] !== undefined && rig.gainDb[eye] !== flashGainDb[eye])) return;
        g.smears++;
        g.smear = { spots: analysis.spots, riseUs: exposure.riseUs, fallUs: exposure.fallUs, mirror: exposure.mirror,
          pixels: frame.pixels.slice() };
      } else {
        g.clock++;
        // Only light at the aimed LED counts: a dim blob elsewhere in a dark frame is not a pulse.
        const at = this.aimSpot[eye];
        const size = rig.size[eye], radius = CLOCK_SPOT_SHARE * Math.min(size.width, size.height);
        const near = analysis.spots.filter(spot => !at || Math.hypot(spot.x - at.x, spot.y - at.y) <= radius);
        clockRows.push({ riseUs: exposure.riseUs, fallUs: exposure.fallUs, lit: near.length > 0 && !near.some(spot => spot.rejection) });
      }
    };
    await this.expose(patternProbeVisits(settings, this.center, probeV, this.readout), opsOf, handle,
      () => eyes.every(eye => probeComplete(got[eye].tries) && got[eye].clock >= PATTERN_GOALS.clock), STEP_LIMIT_MS);
    let clockHz: number | null = null, clockIssue: string | null = null;
    // A dim LED leaves few lit clock frames: integrate more before giving up.
    for (let batch = 1; ; batch++) {
      try { clockHz = fitPulseClock(clockRows, settings.hz, settings.dutyPct).hz; clockIssue = null; }
      catch (error) { clockHz = null; clockIssue = (error as Error).message; }
      if (clockHz !== null || batch >= CLOCK_BATCHES) break;
      await this.expose(patternProbeVisits(settings, this.center, probeV, this.readout), opsOf, handle,
        () => eyes.every(eye => got[eye].clock >= (batch + 1) * PATTERN_GOALS.clock), STEP_LIMIT_MS);
    }
    const slowestHz = Math.min(VERIFY_HZ.low[0], ...this.blocks.map(b => b.frequencyHz));
    const windows: Partial<Record<LiveEye, DutyWindow>> = {};

    const views: Partial<Record<LiveEye, PatternView>> = {};
    const sweeps: Partial<Record<LiveEye, PatternSweep>> = {};
    const unresolved: Partial<Record<LiveEye, Unresolved>> = {};
    const scale = {} as Record<LiveEye, { low: Spot; high: Spot }>;
    const rooms: Partial<Record<LiveEye, SweepRoom>> = {};
    const swingWindow: Partial<Record<LiveEye, SwingWindow>> = {};
    const swings: Partial<Record<LiveEye, { center: Pt; amplitudePx: number; hz: number; commandedV: number }>> = {};
    const swingSeen: Partial<Record<LiveEye, number>> = {};
    /** Each eye's swing light along the sweep, summed over the round's swings. */
    const swingProfiles: Partial<Record<LiveEye, Float64Array>> = {};
    const swingLit: Partial<Record<LiveEye, { along: number; center: Pt; side: ExposureSide; peak: number }[]>> = {};
    const swingChecks: Partial<Record<LiveEye, Omit<SwingCheck, "amplitudePx" | "dotsRatio">>> = {};
    /** The gain the smears fly at: the swing levels its own below it. */
    const flashGainDb: Partial<Record<LiveEye, number>> = {};
    const swingClipped = new Set<LiveEye>();
    // Offsets whose spot left the frame narrow the probe to the symmetric reach still seen.
    const reach = Object.fromEntries(eyes.map(eye => {
      const offsets = got[eye].points.map(p => p.offsetV);
      return [eye, offsets.length ? Math.min(-Math.min(...offsets), Math.max(...offsets)) : 0];
    })) as Record<LiveEye, number>;
    const inReach = (eye: LiveEye) => got[eye].points.filter(p => Math.abs(p.offsetV) <= reach[eye] + 1e-9);
    const endSpot = (eye: LiveEye, sign: number) => inReach(eye).findLast(p => Math.abs(p.offsetV - sign * reach[eye]) < 1e-9)?.spot;
    const fits = Object.fromEntries(eyes.map(eye => [eye, reach[eye] > 0 ? fitProbe(inReach(eye)) : null])) as
      Record<LiveEye, ReturnType<typeof fitProbe>>;
    const probePxPerV = (eye: LiveEye): Pt | null => fits[eye]?.pxPerV ?? null;
    const probeSpread = (eye: LiveEye) => fits[eye]?.spreadPct ?? null;
    for (const eye of eyes) {
      const g = got[eye], size = rig.size[eye], fit = fits[eye];
      const low = fit?.at(-reach[eye]), high = fit?.at(reach[eye]);
      const lowSpot = endSpot(eye, -1), highSpot = endSpot(eye, 1);
      if (!low || !high || !lowSpot || !highSpot) {
        views[eye] = { box: { x: 0, y: 0, width: size.width, height: size.height }, ticks: [], dots: [], ends: null,
          measuredHz: null, smearHz: null, sweepGain: null, dutyPct: null, dutyAtMost: false, matched: 0, expected: 0, verdict: "missing", sweep: null, unresolved: null, room: null,
          pxPerV: null };
        continue;
      }
      scale[eye] = { low: { ...lowSpot, ...low }, high: { ...highSpot, ...high } };
      this.probe[eye] = { spot: { x: (low.x + high.x) / 2, y: (low.y + high.y) / 2 },
        pxPerV: Math.hypot(high.x - low.x, high.y - low.y) / (2 * reach[eye]) };
      const span = { x: high.x - low.x, y: high.y - low.y }, length = Math.hypot(span.x, span.y);
      const e = { x: span.x / (length || 1), y: span.y / (length || 1) };
      const blur = (spot: Spot) => (spot.sxx ?? 0) * e.x * e.x + 2 * (spot.sxy ?? 0) * e.x * e.y + (spot.syy ?? 0) * e.y * e.y;
      const pxPerV = length / (2 * reach[eye]), dotPx = staticDotPx([blur(lowSpot), blur(highSpot)]);
      const peaks = g.points.map(p => p.spot.peak).sort((a, b) => a - b);
      const window = dutyWindow({ dutyPct: settings.dutyPct, pulseLevel: peaks[peaks.length >> 1] / size.max, gainDb: rig.gainDb[eye],
        gainRange: rig.gainRange[eye], apex: apexPulses(clockHz ?? settings.hz, slowestHz, settings.amplitudeV * pxPerV,
          Math.sqrt((blur(lowSpot) + blur(highSpot)) / 2)) });
      if (window) windows[eye] = window;
      const aimV = this.center[eye].x, limitV = rig.envelopeV;
      // The smear plans under the limit less the planner's overshoot on its swing.
      const planLimitV = limitV - commandMarginV(Math.min(limitV, settings.amplitudeV), false);
      const mid = { x: (low.x + high.x) / 2, y: (low.y + high.y) / 2 }, margin = 2 * dotPx + 8;
      const towardV = (sign: number) => Math.max(0, rayToEdge(mid, { x: sign * e.x, y: sign * e.y }, size) - margin) / pxPerV;
      const frame: [number, number] = [aimV - towardV(-1), aimV + towardV(1)];
      const plan = patternSweep({ pwmHz: settings.hz, pxPerV, dotPx, dutyPct: settings.dutyPct, slewVPerMs: rig.slewVPerMs, filterGain: baselineGain,
        roomV: smearRoom(aimV, planLimitV, Math.min(towardV(-1), towardV(1))) });
      const neededV = patternNeedV({ pwmHz: settings.hz, pxPerV, dotPx, filterGain: baselineGain });
      if ("limit" in plan) unresolved[eye] = plan;
      else sweeps[eye] = { ...lockSweepToPulses(plan, clockHz ?? settings.hz, settings.dutyPct), centerV: smearCentre(aimV, planLimitV, plan.amplitudeV) };
      const stills = stillBand[eye].map(c => along(c, e)).sort((a, b) => a - b);
      if (fit && sweeps[eye] && stills.length) {
        // The swing's reach as modelled, with room for the model's error.
        const sweep = sweeps[eye]!, reachPx = 1.2 * baselineGain(sweep.hz) * sweep.amplitudeV * pxPerV, at = fit.at(sweep.centerV - aimV);
        swingWindow[eye] = { center: at, box: { x0: at.x - Math.abs(e.x) * reachPx - HALO_ALONG_PX, x1: at.x + Math.abs(e.x) * reachPx + HALO_ALONG_PX,
          y0: at.y - Math.abs(e.y) * reachPx - HALO_ACROSS_PX, y1: at.y + Math.abs(e.y) * reachPx + HALO_ACROSS_PX }, e,
          still: stills[stills.length >> 1], reachPx: reachPx + HALO_ALONG_PX };
      }
      const sweep = sweeps[eye];
      const neededAt = smearCentre(aimV, limitV, Math.min(neededV, limitV));
      rooms[eye] = { limitV, aimV, frameV: frame, neededV, neededSpanV: [neededAt - neededV, neededAt + neededV],
        spanV: sweep ? [sweep.centerV - sweep.amplitudeV, sweep.centerV + sweep.amplitudeV] : null };
    }
    if (Object.keys(sweeps).length) {
      const live = eyes.filter(eye => sweeps[eye]);
      const start = { ...rig.gainDb };
      Object.assign(flashGainDb, start);
      // Swings still levelling, by the whole periods they expose.
      const periods: Partial<Record<LiveEye, number>> = Object.fromEntries(live.filter(eye => swingWindow[eye]).map(eye => [eye, SWING_PERIODS]));
      for (const eye of live) if (!swingWindow[eye])
        swingChecks[eye] = { periods: 0, pathShare: null, peakPct: null, reason: "No still dot to read the swing against" };
      const accepted = new Set<LiveEye>(), peakOf: Partial<Record<LiveEye, number>> = {};
      const median = (values: number[]) => [...values].sort((a, b) => a - b)[values.length >> 1];
      try {
        // The swing flies right after its smear on the same sinusoid; the
        // first of each eye only follows the probe's hold and may still ring.
        for (let round = 0; round < SWING_ROUNDS && (round === 0 || Object.keys(periods).length); round++) {
          for (const eye of Object.keys(periods) as LiveEye[]) {
            swingSeen[eye] = 0; swingClipped.delete(eye); swingLit[eye] = []; delete swingProfiles[eye];
          }
          await this.expose(patternSmearVisits(sweeps, this.center, this.settle, rig.nowNs(), periods), opsOf, handle,
            () => live.every(eye => got[eye].smears >= PATTERN_GOALS.smear &&
              (!periods[eye] || swingClipped.has(eye) || swingLit[eye]!.length >= SWING_FRAMES)), STEP_LIMIT_MS);
          for (const eye of Object.keys(periods) as LiveEye[]) {
            const clipped = swingClipped.has(eye), list = swingLit[eye]!;
            const peak = clipped ? 1 : list.length ? median(list.map(c => c.peak)) : null;
            peakOf[eye] = peak ?? undefined;
            if (peak === null) { delete periods[eye]; swingChecks[eye] = { periods: 0, pathShare: null, peakPct: null, reason: "No swing exposure arrived" }; continue; }
            if (!clipped && peak <= SWING_PEAK_MAX) { accepted.add(eye); delete periods[eye]; continue; }
            const lowerDb = clipped ? SWING_CLIPPED_DB : 20 * Math.log10(peak / SWING_PEAK_TARGET);
            const least = rig.gainRange[eye].min;
            if (rig.gainDb[eye] > least + 0.1) await rig.setGain(eye, Math.max(least, rig.gainDb[eye] - lowerDb));
            else if (periods[eye]! > 1) periods[eye] = periods[eye]! / 2;
            else {
              delete periods[eye];
              swingChecks[eye] = { periods: 0, pathShare: null, peakPct: 100 * peak, reason: "Swing too bright at the least gain over one period" };
            }
          }
        }
        for (const eye of Object.keys(periods) as LiveEye[])
          swingChecks[eye] = { periods: 0, pathShare: null, peakPct: peakOf[eye] === undefined ? null : 100 * peakOf[eye]!,
            reason: "Swing still too bright after levelling" };
        for (const eye of accepted) {
          const w = swingWindow[eye]!;
          const smear = got[eye].smear, list = swingLit[eye] ?? [];
          const center = { x: median(list.map(c => c.center.x)), y: median(list.map(c => c.center.y)) };
          const spreadRead = smear && list.length ? swingAmplitude(list, w.still, smear, sweeps[eye]!.hz) : null;
          const profile = swingProfiles[eye];
          const grid = profile && spreadRead ? swingPulseFit(profile, Math.round((clockHz ?? settings.hz) / sweeps[eye]!.hz), {
            center: (center.x - w.center.x) * w.e.x + (center.y - w.center.y) * w.e.y,
            amplitude: Math.sqrt(2 * Math.max(0, median(list.map(c => c.along)) - w.still)) || spreadRead.amplitudePx,
            sigma: Math.min(30, Math.max(1.5, Math.sqrt(w.still))) }) : null;
          const onGrid = grid && grid.residual <= SWING_GRID_RESIDUAL ? grid : null;
          const read = onGrid ? swingAmplitude(list, w.still, smear!, sweeps[eye]!.hz, onGrid.amplitudePx) : spreadRead;
          const peakPct = 100 * median(list.map(c => c.peak));
          if (!read) { swingChecks[eye] = { periods: 0, pathShare: null, peakPct, reason: "Swing no wider than the still dot" }; continue; }
          swings[eye] = { center, amplitudePx: read.amplitudePx, hz: sweeps[eye]!.hz, commandedV: sweeps[eye]!.amplitudeV };
          swingChecks[eye] = { periods: read.periods, pathShare: read.pathShare, peakPct, reason: null,
            method: onGrid ? "pulses" : "spread", gridResidual: grid?.residual ?? null };
        }
      } catch (error) {
        if (!(error as { refused?: boolean }).refused) throw error;
        for (const eye of live) {
          unresolved[eye] = { limit: "speed", suggestedHz: Math.floor(0.7 * settings.hz / 10) * 10 };
          delete sweeps[eye];
          if (rooms[eye]) rooms[eye]!.spanV = null;
        }
      } finally {
        for (const eye of live) if (rig.gainDb[eye] !== start[eye]) await rig.setGain(eye, start[eye]);
      }
    }
    for (const eye of eyes) {
      if (views[eye]) continue;
      const g = got[eye], size = rig.size[eye], sweep = sweeps[eye];
      const ends = scale[eye];
      if (!sweep || !g.smear) {
        const box = { x: 0, y: 0, width: size.width, height: size.height };
        views[eye] = { box, ticks: [], dots: [], ends: [ends.low, ends.high], measuredHz: null, smearHz: null, sweepGain: null, dutyPct: null, dutyAtMost: false, matched: 0,
          expected: 0, verdict: unresolved[eye] ? "unresolvable" : "missing", sweep: sweep ?? null, unresolved: unresolved[eye] ?? null,
          room: rooms[eye] ?? null, pxPerV: probePxPerV(eye), probeSpreadPct: probeSpread(eye) };
        continue;
      }
      const view = judgePattern({ hz: settings.hz, dutyPct: settings.dutyPct, size, sweepGain: baselineGain(sweep.hz), clockHz,
        low: { spot: ends.low, volts: this.center[eye].x - reach[eye] },
        high: { spot: ends.high, volts: this.center[eye].x + reach[eye] },
        smear: { spots: g.smear.spots, riseUs: g.smear.riseUs, fallUs: g.smear.fallUs, mirror: g.smear.mirror,
          crossingUs: smearCrossingUs(g.smear.fallUs, sweep.periodUs) },
        swing: swings[eye] ?? null });
      const check: SwingCheck | null = swingChecks[eye] ? { amplitudePx: null, dotsRatio: null, ...view.swingCheck, ...swingChecks[eye] }
        : view.swingCheck ?? null;
      const withSweep = { ...view, sweep, room: rooms[eye] ?? null, pxPerV: probePxPerV(eye), probeSpreadPct: probeSpread(eye),
        swingCheck: check };
      views[eye] = view.verdict === "ok" && clockHz === null ? { ...withSweep, verdict: "clock" } : withSweep;
      s.frame("pattern" + eye, this.images[eye].crop(g.smear.pixels, view.box), { tCapture: Date.now() });
    }
    for (const eye of eyes) {
      const view = views[eye], window = windows[eye];
      if (!view || !window) continue;
      // A brightness the later steps cannot measure fails here, before Scan.
      const verdict = settings.dutyPct > window.max ? "too-bright" as const
        : clockHz === null && settings.dutyPct < window.min ? "too-dim" as const : view.verdict;
      views[eye] = { ...view, dutyWindow: window, verdict };
    }
    const picture: PatternPicture = { eyes: views, clockHz, clockIssue };
    s.telemetry({ pattern: picture });
    const passed = eyes.every(eye => views[eye]?.verdict === "ok");
    if (passed) this.hz = clockHz!;
    return passed;
  }

  private async axes() {
    const { rig, settings, eyes, signal, s } = this;
    const { visits, roles, stepV } = axesVisits(settings, this.center, this.readout);
    const zooms = {} as Record<LiveEye, Zoom>;
    for (const eye of eyes) {
      const { width, height } = rig.size[eye], probe = this.probe[eye];
      const reach = settings.amplitudeV * (probe?.pxPerV ?? DEFAULT_PX_PER_V) / AXES_FILL;
      zooms[eye] = zoomAround(probe?.spot ?? { x: width / 2, y: height / 2 }, { x: reach, y: reach }, ZOOM_WIDTH, ZOOM_HEIGHT);
    }
    const got = Object.fromEntries(eyes.map(eye => [eye, { rest: [] as Pt[], x: [] as Pt[], y: [] as Pt[] }])) as
      Record<LiveEye, Record<AxesRole, Pt[]>>;
    for (const eye of eyes) this.work.beginSweep(eye, zooms[eye]);
    await this.expose({ visits, roles }, () => ({ frame: true, evidence: "scan" }), ({ role: { eye, role } }, { analysis }) => {
      const spot = cleanSpot(analysis.spots);
      if (spot) got[eye][role].push(spot);
    }, () => eyes.every(eye => (["rest", "x", "y"] as const).every(role => got[eye][role].length >= AXES_EXPOSURES)), STEP_LIMIT_MS);
    const picture: AxesPicture = { eyes: {}, stepV };
    for (const eye of eyes) {
      const { width, height } = rig.size[eye];
      picture.eyes[eye] = { ...judgeAxes({ rest: medianPoint(got[eye].rest), x: medianPoint(got[eye].x), y: medianPoint(got[eye].y),
        stepV, amplitudeV: settings.amplitudeV, expected: rig.expectedSteps(eye, this.center[eye]),
        size: { width, height, scale: this.scale(eye) } }), zoom: zooms[eye] };
      await this.publishEvidence("axes" + eye, eye, "windowFrame");
      const view = picture.eyes[eye];
      if (view?.rest && view.pxPerV.x && view.pxPerV.y) this.trail[eye] = { rest: view.rest, pxPerV: { x: view.pxPerV.x, y: view.pxPerV.y } };
    }
    s.telemetry({ axes: picture });
    return eyes.every(eye => picture.eyes[eye]?.verdict === "ok");
  }

  /** Per measured eye, the wide-view outline of the LED positions whose aim
   *  pose for that eye stays inside the aim limit. The eye's volts are close
   *  to linear in the wide pixel: from the pixel its mirror aims at with no
   *  volts, a grid spanning ±1.2 × the limit in volts is mapped back to
   *  pixels and the accepted ones hulled, so a small limit still yields a
   *  region and an empty one means the eye reaches nothing in view. The
   *  eyes' regions need not overlap. */
  private wideReach(): Partial<Record<LiveEye, Pt[]>> | null {
    if (this.reach !== undefined) return this.reach;
    const { width, height } = this.rig.size.C;
    const limitV = this.rig.envelopeV;
    const sideOf = (eye: LiveEye) => eye === "L" ? "left" as const : "right" as const;
    const at = (p: Pt) => {
      try { return { pose: this.rig.aimPose(p, null), refused: {} as Partial<Record<LiveEye, number>> }; }
      catch (error) {
        const out = error as Partial<Outside>;
        return out.outside && out.pose ? { pose: out.pose, refused: out.needs ?? {} } : null;
      }
    };
    const hulls: Partial<Record<LiveEye, Pt[]>> = {};
    for (const eye of this.eyes) {
      const volts = (p: Pt) => at(p)?.pose[sideOf(eye)] ?? null;
      let p = { x: width / 2, y: height / 2 }, jacobian: number[] | null = null;
      for (let step = 0; step < 4; step++) {
        const v = volts(p), vx = volts({ x: p.x + REACH_PROBE_PX, y: p.y }), vy = volts({ x: p.x, y: p.y + REACH_PROBE_PX });
        if (!v || !vx || !vy) break;
        const j = [(vx.x - v.x) / REACH_PROBE_PX, (vy.x - v.x) / REACH_PROBE_PX, (vx.y - v.y) / REACH_PROBE_PX, (vy.y - v.y) / REACH_PROBE_PX];
        const det = j[0] * j[3] - j[1] * j[2];
        if (!(Math.abs(det) > 1e-12)) break;
        jacobian = [j[3] / det, -j[1] / det, -j[2] / det, j[0] / det];
        p = { x: p.x - (jacobian[0] * v.x + jacobian[1] * v.y), y: p.y - (jacobian[2] * v.x + jacobian[3] * v.y) };
      }
      if (!jacobian) continue;
      const inside: Pt[] = [];
      for (let j = 0; j <= REACH_GRID; j++) for (let i = 0; i <= REACH_GRID; i++) {
        const u = (2 * i / REACH_GRID - 1) * 1.2 * limitV, w = (2 * j / REACH_GRID - 1) * 1.2 * limitV;
        const q = { x: p.x + jacobian[0] * u + jacobian[1] * w, y: p.y + jacobian[2] * u + jacobian[3] * w };
        if (q.x < 0 || q.y < 0 || q.x > width || q.y > height) continue;
        const found = at(q);
        if (found && found.refused[eye] === undefined) inside.push(q);
      }
      if (inside.length) hulls[eye] = inside.length >= 3 ? convexHull(inside) : inside;
    }
    return this.reach = Object.keys(hulls).length ? hulls : null;
  }

  /** Whether this block's ring would be too short to read: its trail
   *  amplitude from the block's own flashes against the still dot. */
  private ringUnreadable(eye: LiveEye, index: number) {
    const block = this.blocks[index];
    const { tones } = measureTones([block], this.flashes.filter(f => f.block === index).map(f => ({ ...f, block: 0 })), [],
      this.scanSettings, this.rig.dPerVolt);
    const h = tones.find(t => t.eye === eye)?.h;
    const stills = this.rings.filter(r => r.eye === eye && r.rest && r.spread).map(r => (r.spread!.sxx + r.spread!.syy) / 2)
      .sort((a, b) => a - b);
    if (!h || !stills.length) return false;
    const amplitudePx = Math.hypot(h.re, h.im) * this.scanSettings.amplitudeV;
    // Only a clearly short trail skips its rings; a borderline one flies them and its ring decides.
    return amplitudePx * amplitudePx / 2 < RING_PREDICT_MARGIN * RING_RESOLVE_RATIO * stills[stills.length >> 1];
  }

  /** A ring exposure's light within twice the drive's reach of the aim spot:
   *  the lit scene elsewhere in a long exposure is not the trail. */
  /** The window around the still dot that a trail of the drive amplitude stays inside. */
  private trailWindow(eye: LiveEye) {
    const trail = this.trail[eye];
    if (!trail) return null;
    const a = this.settings.amplitudeV, k = trail.pxPerV;
    const reach = { x: a * (Math.abs(k.x.x) + Math.abs(k.y.x)), y: a * (Math.abs(k.x.y) + Math.abs(k.y.y)) };
    const half = { x: 2 * reach.x + RING_MARGIN_PX, y: 2 * reach.y + RING_MARGIN_PX };
    return { x0: trail.rest.x - half.x, y0: trail.rest.y - half.y, x1: trail.rest.x + half.x, y1: trail.rest.y + half.y };
  }

  /** Spots inside the trail window: a dim blob elsewhere in a dark frame is not the LED. */
  private onTrail<S extends Pt>(eye: LiveEye, spots: S[]) {
    const w = this.trailWindow(eye);
    return w ? spots.filter(s => s.x >= w.x0 && s.x <= w.x1 && s.y >= w.y0 && s.y <= w.y1) : spots;
  }

  /** The frame work a ring's spread needs: the trail window, or the whole frame before Axes measured one. */
  private ringOps(eye: LiveEye): Omit<FrameOps, "thresholdPct"> {
    const w = this.trailWindow(eye);
    return w ? { window: w } : { frame: true };
  }

  private ringSpread(eye: LiveEye, raster: DynamicsRaster | null, result: FrameResult & { analysis: FrameAnalysis }): SpreadResult {
    const w = this.trailWindow(eye), { analysis } = result;
    if (w && !raster) return { invalid: "Frame overwritten before it was read" };
    if (!w || !raster) return analysis.spread ? { spread: analysis.spread } : { invalid: analysis.spreadInvalid ?? "No ring exposure" };
    return result.window ?? { invalid: "No ring exposure" };
  }

  private async useFlashGain(eyes: readonly LiveEye[]) {
    this.flashGain ??= { ...this.rig.gainDb };
    for (const eye of eyes) if (this.rig.gainDb[eye] !== this.flashGain[eye]) await this.rig.setGain(eye, this.flashGain[eye]);
  }

  /** Camera timing whose longest pulse is the eye's ring exposure. */
  private get ringTiming(): Record<LiveEye, RingTiming> {
    const t = this.settledTiming;
    return { L: { ...t.L, maxPulseUs: Math.min(t.L.maxPulseUs, this.ringUs.L), arcs: this.ringArcs.L },
      R: { ...t.R, maxPulseUs: Math.min(t.R.maxPulseUs, this.ringUs.R), arcs: this.ringArcs.R } };
  }

  /** Flies ring exposures at the ring gain until `enough`. A clipped ring is
   *  never measured: its eye's gain drops (at the lowest gain, its exposure
   *  halves, down to one `periodUs`, where every call starts it at least) and the plan flies again; a dim one
   *  raises the gain for the next. An eye still clipped at the lowest gain and
   *  shortest exposure stops flying. Returns whether `enough` was met for
   *  every eye, and which eyes stayed clipped. */
  private async levelledRings<R extends { eye: LiveEye; arc?: Arc }>(eyes: readonly LiveEye[], plan: () => Plan<R>, eyeOf: (role: R) => LiveEye | null,
                                 accept: (eye: LiveEye, lit: SpreadResult & { spread: object }, exposure: Exposure<R>) => void,
                                 enough: (eyes: readonly LiveEye[]) => boolean, limitMs: number, periodUs: number, shown = true, label = "") {
    const { rig, signal } = this;
    const flash = this.flashGain ?? rig.gainDb;
    for (const eye of eyes) {
      // Arcs keep the light per exposure: a faster rate needs proportionally fewer.
      const arcUs = this.ringArcUs[eye];
      if (arcUs !== null) this.ringArcs[eye] = Math.max(1, Math.min(MAX_RING_ARCS, 2 ** Math.round(Math.log2(periodUs / arcUs))));
      if (this.ringArcs[eye] === 1) this.ringUs[eye] = Math.max(this.ringUs[eye], Math.ceil(periodUs));
    }
    for (const eye of eyes) {
      if (this.ringGain[eye] !== undefined) continue;
      const pulses = this.ringUs[eye] / this.ringArcs[eye] * this.hz / 1e6;
      this.ringGain[eye] = Math.max(rig.gainRange[eye].min, flash[eye] - 20 * Math.log10(Math.max(1, RING_STACK * pulses)));
    }
    const clipped = new Set<LiveEye>(), unseen = new Set<LiveEye>(), stuck = new Set<LiveEye>();
    const result = (complete: boolean) => ({ complete: complete && !stuck.size, clipped: new Set([...clipped, ...stuck]) });
    for (let round = 0; round < RING_LEVEL_ROUNDS; round++) {
      const live = eyes.filter(eye => !stuck.has(eye));
      if (!live.length) return result(false);
      for (const eye of live) if (rig.gainDb[eye] !== this.ringGain[eye]) await rig.setGain(eye, this.ringGain[eye]!);
      clipped.clear();
      const peaks: Partial<Record<LiveEye, number>> = {}, accepted = new Set<LiveEye>(), dark = new Map<LiveEye, number>();
      const flown = Object.fromEntries(live.map(eye => [eye, { gainDb: this.ringGain[eye]!, exposureUs: this.ringUs[eye], arcs: this.ringArcs[eye],
        fullPx: 0, measured: 0 }]));
      const arcSums: Partial<Record<LiveEye, Map<number, MomentSums>>> = {};
      const finished = await this.expose(plan(), role => {
        const eye = eyeOf(role);
        return eye && live.includes(eye) ? { ...this.ringOps(eye), fullPx: true } : null;
      }, async (exposure, result, raster) => {
        const eye = eyeOf(exposure.role)!;
        let lit = this.ringSpread(eye, raster, result);
        if (lit.invalid === SATURATED) {
          clipped.add(eye);
          if (shown && raster) await this.observe(eye, raster, "clipped");
          return;
        }
        const level = raster && lit.peak !== undefined ? (lit.peak - (lit.background ?? 0)) / (raster.max - (lit.background ?? 0)) : null;
        if (level !== null) peaks[eye] = Math.max(peaks[eye] ?? 0, level);
        if (!lit.spread) {
          dark.set(eye, (dark.get(eye) ?? 0) + 1);
          return;
        }
        const arc = exposure.role.arc;
        if (arc) {
          // An arc counts once every arc of its period is in; they add up to one ring.
          const parts = arcSums[eye] ??= new Map();
          if (lit.sums) parts.set(arc.index, lit.sums);
          if (parts.size < arc.of) return;
          const whole = spreadOfSums([...parts.values()]);
          parts.clear();
          if (!whole) return;
          lit = { ...lit, spread: whole };
        }
        accepted.add(eye);
        flown[eye].measured++;
        if (result.fullPx !== undefined) flown[eye].fullPx = Math.max(flown[eye].fullPx, result.fullPx);
        if (shown && raster) await this.observe(eye, raster, "scan");
        accept(eye, lit, exposure);
      }, () => enough(live) || clipped.size > 0 || live.some(eye => !accepted.has(eye) && (dark.get(eye) ?? 0) >= RING_DARK_TRIES),
      limitMs);
      const complete = finished && enough(live);
      this.ringLevels = [...this.ringLevels, ...live.map(eye => ({ label, round, eye, ...flown[eye], peak: peaks[eye] ?? null,
        clipped: clipped.has(eye) }))].slice(-200);
      this.s.telemetry({ ringLevels: this.ringLevels });
      unseen.clear();
      for (const eye of live) {
        const peak = peaks[eye];
        if (clipped.has(eye) || peak === undefined || peak >= RING_PEAK.low) continue;
        // A ring too dim to measure flies again brighter; a dim measured one brightens the next.
        if (!accepted.has(eye)) unseen.add(eye);
        const raise = 20 * Math.log10(RING_PEAK.aim / Math.max(peak, 0.01));
        this.ringGain[eye] = Math.min(rig.gainRange[eye].max,
          this.ringGain[eye]! + Math.min(accepted.has(eye) ? RING_RAISE_DB : 2 * RING_RAISE_DB, raise));
      }
      if (!clipped.size && (complete || !unseen.size)) return result(complete);
      for (const eye of clipped) {
        if (this.ringGain[eye]! > rig.gainRange[eye].min + 0.5)
          this.ringGain[eye] = Math.max(rig.gainRange[eye].min, this.ringGain[eye]! - RING_LOWER_DB);
        else if (this.ringArcs[eye] === 1 && this.ringUs[eye] / 2 >= periodUs) this.ringUs[eye] = Math.round(this.ringUs[eye] / 2);
        // One period still clips at the least gain: split it into arcs.
        else if (this.ringArcs[eye] < MAX_RING_ARCS) {
          this.ringArcs[eye] *= 2;
          this.ringUs[eye] = Math.ceil(periodUs);
          this.ringArcUs[eye] = periodUs / this.ringArcs[eye];
        }
        else stuck.add(eye);
      }
      for (const eye of stuck) clipped.delete(eye);
    }
    return result(false);
  }

  /** The gain, exposure and arcs a ring of this eye flies at now. */
  private ringLevel(eye: LiveEye) {
    return `${this.ringGain[eye]}/${this.ringUs[eye]}/${this.ringArcs[eye]}`;
  }

  /** This run's paired differences per eye and flown record pair, one per Verify flight. */
  private flights = new Map<string, Paired[]>();
  /** The paired difference over every flight of the same two record sets: their mean, with σ holding
   *  each flight's own scatter and the scatter between flights. */
  private pairedOverFlights(eye: LiveEye, flight: Paired | null) {
    if (!flight) return null;
    const key = eye + JSON.stringify(this.flown?.[eye] ?? null);
    const all = [...this.flights.get(key) ?? [], flight];
    this.flights.set(key, all);
    return combineFlights(all);
  }

  /** A window on the rest spot whose drive ring fills `fill` of it, at
   *  the axes' measured scale; null before Axes measured it. */
  private ringZoom(eye: LiveEye, fill: number, outWidth: number, outHeight: number): Zoom | null {
    const trail = this.trail[eye];
    if (!trail) return null;
    const a = this.settings.amplitudeV, k = trail.pxPerV;
    const reach = { x: a * Math.max(Math.hypot(k.x.x, k.x.y), Math.hypot(k.y.x, k.y.y)) / fill,
      y: a * Math.max(Math.hypot(k.x.x, k.x.y), Math.hypot(k.y.x, k.y.y)) / fill };
    return zoomAround(trail.rest, reach, outWidth, outHeight);
  }

  /** One window per eye for every Scan cell, so a row's streaks share a scale. */
  private cellZoom(eye: LiveEye) {
    return this.ringZoom(eye, CELL_FILL, CELL_WIDTH, CELL_HEIGHT);
  }

  private get scanSettings(): LiveSettings {
    return { ...this.settings, hz: this.hz };
  }

  private publishCells() {
    this.s.telemetry({ cells: this.cells.map(cell => ({ ...cell })) });
  }

  private async scan(only?: { eye: LiveEye; block: number }) {
    const { rig, eyes, signal, s, blocks } = this;
    const settings = this.scanSettings;
    if (!this.cells.length) {
      this.cells = blocks.flatMap((block, index) => eyes.map(eye => ({ eye, axis: block.axis, frequencyHz: block.frequencyHz,
        block: index, state: "pending" as const, reason: null, flashes: 0, rings: 0 })));
    }
    const cellOf = (eye: LiveEye, block: number) => this.cells.find(c => c.eye === eye && c.block === block)!;
    if (only && !blocks[only.block]) throw new Error("No such scan cell");
    for (const [index, block] of blocks.entries()) {
      const runEyes = only ? (only.block === index ? [only.eye] : []) : eyes.filter(eye => cellOf(eye, index).state !== "good");
      if (!runEyes.length) continue;
      this.flashes = this.flashes.filter(f => f.block !== index || !runEyes.includes(f.eye));
      this.rings = this.rings.filter(r => r.block !== index || !runEyes.includes(r.eye));
      const counts = Object.fromEntries(runEyes.map(eye => [eye, { flashes: 0, rings: 0, rests: 0, edge: 0, saturated: 0 }])) as
        Record<LiveEye, { flashes: number; rings: number; rests: number; edge: number; saturated: number }>;
      for (const eye of runEyes) {
        Object.assign(cellOf(eye, index), { state: "running", reason: null, flashes: 0, rings: 0, ringUnresolved: false });
        this.work.beginSweep(eye, this.cellZoom(eye));
      }
      this.publishCells();
      const scoped = { ...settings, eye: runEyes.length === 2 ? "both" as const : runEyes[0] };
      const short = new Set<LiveEye>();
      const reject = (eye: LiveEye, reason = cellReason(counts[eye], { flashes: FLASHES_PER_BLOCK, rings: RINGS_PER_BLOCK })) => {
        short.add(eye);
        Object.assign(cellOf(eye, index), { state: "rejected", reason });
      };
      // Flashes and the still dot: one pulse each, at the gain Aim chose.
      await this.useFlashGain(runEyes);
      const flashPlan = blockVisits(block, index, scoped, this.center, this.settledTiming, rig.nowNs(), false);
      // The still dot sits at the aim at the flashes' gain: one block's serves the others.
      const stillKnown = (eye: LiveEye) => this.rings.some(r => r.eye === eye && r.rest && r.spread && r.block !== index);
      const flashed = (eye: LiveEye) => counts[eye].flashes >= FLASHES_PER_BLOCK &&
        (counts[eye].rests >= RINGS_PER_BLOCK || stillKnown(eye));
      const flashesDone = await this.expose(flashPlan, role => !counts[role.eye] ? null : role.kind === "rest" ? this.ringOps(role.eye) : { frame: true },
        async ({ exposureId, role, side: exposure }, result, raster) => {
        const c = counts[role.eye], { analysis } = result;
        if (role.kind === "rest") {
          const lit = this.ringSpread(role.eye, raster, result);
          if (lit.invalid === SATURATED) c.saturated++;
          this.rings.push({ eye: role.eye, block: index, exposureId, periods: 0, spread: lit.spread ?? null, invalid: lit.invalid,
            rest: true });
          if (lit.spread) c.rests++;
          return;
        }
        const spots = this.onTrail(role.eye, analysis.spots);
        const spot = spots.length === 1 ? spots[0] : undefined;
        const invalid = spots.length > 1 ? "Multiple bright regions" : spot?.rejection === "edge"
          ? "LED touches the frame edge" : spot?.rejection === "saturated" ? "LED is saturated" : undefined;
        if (spot?.rejection === "edge") c.edge++;
        if (spot?.rejection === "saturated") c.saturated++;
        this.flashes.push({ eye: role.eye, block: index, exposureId, riseUs: exposure.riseUs, fallUs: exposure.fallUs,
          spot, invalid, segments: exposure.segments });
        if (!invalid && spot) {
          c.flashes++;
          if (raster) await this.observe(role.eye, raster, "flash");
        }
        Object.assign(cellOf(role.eye, index), { flashes: c.flashes, rings: c.rings });
      }, () => runEyes.every(flashed), BLOCK_LIMIT_MS);
      if (!flashesDone) for (const eye of runEyes) if (!flashed(eye)) reject(eye);
      this.publishCells();
      // A trail the flashes say is about the still dot's size cannot be read:
      // that cell is measured by its flashes alone and flies no rings.
      const flashesOnly = new Set(runEyes.filter(eye => !short.has(eye) && this.ringUnreadable(eye, index)));
      for (const eye of flashesOnly) cellOf(eye, index).ringUnresolved = true;
      // Rings: whole periods, at a gain that keeps their stacked pulses unclipped.
      const ringEyes = runEyes.filter(eye => !short.has(eye) && !flashesOnly.has(eye));
      if (ringEyes.length) {
        const ringScoped = { ...settings, eye: ringEyes.length === 2 ? "both" as const : ringEyes[0] };
        const { complete, clipped } = await this.levelledRings(ringEyes,
          () => blockVisits(block, index, ringScoped, this.center, this.ringTiming, rig.nowNs(), true),
          role => role.kind === "ring" ? role.eye : null,
          (eye, lit, exposure) => {
            const periods = Math.round((exposure.side.fallUs - exposure.side.riseUs) * block.frequencyHz / 1e6);
            this.rings.push({ eye, block: index, exposureId: exposure.exposureId, periods, spread: lit.spread, rest: false });
            counts[eye].rings++;
            Object.assign(cellOf(eye, index), { flashes: counts[eye].flashes, rings: counts[eye].rings });
          },
          live => live.every(eye => counts[eye].rings >= RINGS_PER_BLOCK), BLOCK_LIMIT_MS, 1e6 / block.frequencyHz, true,
          `${block.axis} ${block.frequencyHz} Hz`);
        if (!complete) for (const eye of ringEyes) if (counts[eye].rings < RINGS_PER_BLOCK) {
          reject(eye, clipped.has(eye) ? "saturated" : undefined);
        }
        this.publishCells();
      }
      for (const eye of runEyes) {
        if (!short.has(eye)) cellOf(eye, index).state = "good";
        // A rejected cell shows what clipped it; a good one its measured rings,
        // or its flashes when it flew none.
        const cell = cellOf(eye, index);
        await this.publishEvidence("cell" + index + eye, eye, ...(cell.state === "rejected" && cell.reason === "saturated"
          ? ["clippedFrame", "windowFrame"] as const
          : flashesOnly.has(eye) ? ["flashFrame", "trailFrame"] as const : ["windowFrame", "flashFrame", "trailFrame"] as const));
      }
      const { tones } = measureTones(blocks, this.flashes, this.rings, settings, rig.dPerVolt);
      for (const tone of tones) if (tone.ringUnresolved) {
        const cell = this.cells.find(c => c.eye === tone.eye && c.axis === tone.axis && c.frequencyHz === tone.frequencyHz);
        if (cell) cell.ringUnresolved = true;
      }
      this.publishCells();
      s.telemetry({ tones });
    }
    if (!only && settings.study === "response") await this.resonanceLadder();
    return this.cells.every(cell => cell.state === "good");
  }

  /** The resonance ladder of each measured eye, one axis after the other:
   *  a single-axis sinusoid about the aim, uncompensated, at 0.9 of the
   *  planner's acceleration cap, from 200 Hz up in 10 Hz steps, then in
   *  2 Hz steps ±15 Hz about the f₀ of a smooth fit to each eye's coarse
   *  tones. Each tone is read from the streak its exposure's LED pulses
   *  leave, against a still dot of the same length and gain; the reads run
   *  on the frame workers, seeded from the tone's earlier frames, the
   *  previous tone and the stored record. A tone whose frames pin at a
   *  bound or disagree flies once more, then stays out of the fit. */
  private async resonanceLadder() {
    const { rig, eyes, s } = this;
    rig.useMirror(null);
    this.ladder = eyes.flatMap(eye => LIVE_AXES.map(axis => ({ eye, axis, tones: [], fit: null, issue: null, gainDb: null, pulses: null,
      stillPeak: null, coarseHz: null })));
    this.ladderThumbs = {};
    s.telemetry({ resonanceThumbs: {} });
    const entry = (eye: LiveEye, axis: Axis) => this.ladder.find(l => l.eye === eye && l.axis === axis)!;
    const publish = () => s.telemetry({ resonance: this.ladder.map(l => ({ ...l, tones: [...l.tones] })) });
    publish();
    const clockHz = this.hz;
    for (const axis of LIVE_AXES) {
      const live = eyes.filter(eye => {
        const trail = this.trail[eye];
        if (trail) return true;
        entry(eye, axis).issue = "No image scale from Axes";
        return false;
      });
      if (!live.length) continue;
      const geometry = Object.fromEntries(live.map(eye => {
        const k = this.trail[eye]!.pxPerV[axis], norm = Math.hypot(k.x, k.y);
        const { width, height } = rig.size[eye];
        // Room for the largest streak a plausible mirror through the filter can draw, plus the dot's halo.
        const peakPx = ladderBoundPx(330, LADDER_MAX_V, norm);
        const reachPx = Math.round(Math.min(0.45 * Math.min(width, height), Math.max(24, peakPx + HALO_ACROSS_PX)));
        const center = this.trail[eye]!.rest, side = Math.min(2 * reachPx + 1, width, height);
        const box = { x: Math.max(0, Math.min(width - side, Math.round(center.x - side / 2))),
          y: Math.max(0, Math.min(height - side, Math.round(center.y - side / 2))), width: side, height: side };
        return [eye, { e: { x: k.x / norm, y: k.y / norm }, reachPx, center, pxPerV: norm, box }];
      })) as Record<LiveEye, { e: Pt; reachPx: number; center: Pt; pxPerV: number; box: { x: number; y: number; width: number; height: number } }>;
      const profileOps = (eye: LiveEye) => {
        const g = geometry[eye];
        return { center: g.center, e: g.e, reach: g.reachPx, across: HALO_ACROSS_PX / 2, background: "median" as const };
      };
      // The still dot, levelled: the exposure's stacked pulses stay below full scale.
      const flash = this.flashGain ?? rig.gainDb;
      const level = Object.fromEntries(live.map(eye => [eye, {
        pulses: LADDER.pulses as number,
        gainDb: Math.max(rig.gainRange[eye].min, flash[eye] - 20 * Math.log10(LADDER.pulses)) }])) as
        Record<LiveEye, { pulses: number; gainDb: number }>;
      const dwellOf = (eye: LiveEye) => Math.round(level[eye].pulses * 1e6 / clockHz);
      const still: Partial<Record<LiveEye, Float64Array>> = {};
      for (let round = 0; round < 6 && live.some(eye => !still[eye]); round++) {
        const pending = live.filter(eye => !still[eye] && !entry(eye, axis).issue);
        if (!pending.length) break;
        for (const eye of pending) if (rig.gainDb[eye] !== level[eye].gainDb) await rig.setGain(eye, level[eye].gainDb);
        const plan: Plan<{ eye: LiveEye }> = { visits: [], roles: new Map() };
        for (const [i, eye] of pending.entries()) {
          plan.visits.push({ id: i, eye, cameras: [eye], settleUs: this.settledTiming[eye].readoutUs, dwellUs: dwellOf(eye),
            target: { volts: this.center[eye] } });
          plan.roles.set(i, { eye });
        }
        const frames = Object.fromEntries(pending.map(eye => [eye, [] as { profile: Float64Array; peak: number }[]])) as
          Record<LiveEye, { profile: Float64Array; peak: number }[]>;
        await this.expose(plan, ({ eye }) => {
          const g = geometry[eye];
          return { profile: profileOps(eye),
            peak: { x0: g.center.x - g.reachPx, y0: g.center.y - g.reachPx, x1: g.center.x + g.reachPx, y1: g.center.y + g.reachPx } };
        }, ({ role: { eye } }, result) => {
          if (result.profile) frames[eye].push({ profile: result.profile, peak: result.peak! });
        }, () => pending.every(eye => frames[eye].length >= LADDER.framesPerTone), STEP_LIMIT_MS);
        for (const eye of pending) {
          const got = frames[eye], l = level[eye];
          if (!got.length) { entry(eye, axis).issue = "No still-dot exposure arrived"; continue; }
          const peak = Math.max(...got.map(f => f.peak));
          entry(eye, axis).stillPeak = peak;
          if (peak >= LADDER_CLIP) {
            if (l.gainDb > rig.gainRange[eye].min + 0.1) l.gainDb = Math.max(rig.gainRange[eye].min, l.gainDb - 6);
            else if (l.pulses > LADDER.minPulses) l.pulses = Math.max(LADDER.minPulses, Math.floor(l.pulses / 2));
            else entry(eye, axis).issue = `LED too bright for the ladder: ${LADDER.minPulses} pulses clip at the least gain`;
            continue;
          }
          if (peak < LADDER_DIM && l.gainDb < flash[eye] - 0.1) { l.gainDb = Math.min(flash[eye], l.gainDb + 6); continue; }
          const sum = new Float64Array(got[0].profile.length);
          for (const f of got) f.profile.forEach((v, i) => { sum[i] += v; });
          let total = 0;
          for (const v of sum) total += v;
          still[eye] = sum.map(v => v / total / l.pulses);
          Object.assign(entry(eye, axis), { gainDb: l.gainDb, pulses: l.pulses, dotWidthPx: dotWidthPx(still[eye]!) });
        }
      }
      for (const eye of live) if (!still[eye] && !entry(eye, axis).issue) entry(eye, axis).issue = "Still dot did not level";
      const ready = live.filter(eye => still[eye]);
      publish();
      /** The stored record's shape, else a nominal mirror's: it scales one tone's read into the next one's seed. */
      const model = Object.fromEntries(ready.map(eye => {
        const r = rig.stored[eye]?.[axis];
        return [eye, r ? { f0: boundedValue(r.resonanceHz), q: boundedValue(r.q) } : { f0: NOMINAL_MIRROR.resonanceHz, q: NOMINAL_MIRROR.q }];
      })) as Record<LiveEye, { f0: number; q: number }>;
      const crops: Record<LiveEye, Map<number, Uint16Array>> = { L: new Map(), R: new Map() };
      const seedOf = (eye: LiveEye, tone: LadderTone, reads: StreakRead[]): StreakSeed => {
        const good = reads.filter(r => !r.bound);
        const mid = (v: number[]) => [...v].sort((a, b) => a - b)[v.length >> 1];
        if (good.length) return { amplitudePx: mid(good.map(r => r.amplitudePx)), residual: mid(good.map(r => r.residual)) };
        const m = model[eye], shape = (hz: number) => ladderShape(hz, m.f0, m.q);
        const last = entry(eye, axis).tones.findLast(t => t !== tone && t.state === "ok" && t.amplitudePx !== null);
        if (last) return { amplitudePx: last.amplitudePx! * tone.ampV / last.ampV * shape(tone.hz) / shape(last.hz) };
        return { amplitudePx: geometry[eye].pxPerV * tone.ampV * shape(tone.hz) };
      };
      const flyTone = async (hzOf: Partial<Record<LiveEye, number>>, fine: boolean) => {
        const flying = ready.filter(eye => hzOf[eye] !== undefined);
        const tones = Object.fromEntries(flying.map(eye => {
          const hz = hzOf[eye]!, ampV = ladderAmplitudeV(hz, this.center[eye][axis], rig.envelopeV);
          const tone: LadderTone = { hz, ampV, amplitudePx: null, sdPx: null, frames: 0, fine,
            state: aliased(hz, clockHz) ? "aliased" : ampV < LADDER_MIN_V ? "refused" : "ok" };
          entry(eye, axis).tones.push(tone);
          return [eye, tone];
        })) as Record<LiveEye, LadderTone>;
        let run = flying.filter(eye => tones[eye].state === "ok");
        let refusals = 0, reflown = false;
        while (run.length) {
          const reads = Object.fromEntries(run.map(eye => [eye, [] as StreakRead[]])) as Record<LiveEye, StreakRead[]>;
          const plan: Plan<{ eye: LiveEye }> = { visits: [], roles: new Map() };
          const originNs = rig.nowNs();
          let id = 0;
          for (const eye of run) {
            const tone = tones[eye], periodUs = Math.round(1e6 / tone.hz);
            const shape = { kind: "ring" as const, periodUs, ampRad: tone.ampV, ratio: 0, axisRad: axis === "x" ? 0 : Math.PI / 2 };
            for (let k = 0; k < LADDER.framesPerTone + 1; k++) {
              plan.visits.push({ id, eye, cameras: [eye], target: { volts: this.center[eye] }, shape, phaseAnchorNs: originNs,
                settleUs: k === 0 ? LADDER.settleUs : this.settledTiming[eye].readoutUs, dwellUs: dwellOf(eye) });
              plan.roles.set(id++, { eye });
            }
          }
          for (const eye of run) if (rig.gainDb[eye] !== level[eye].gainDb) await rig.setGain(eye, level[eye].gainDb);
          try {
            await this.expose(plan, ({ eye }) => {
              if (!reads[eye]) return null;
              const t = tones[eye], g = geometry[eye];
              return { profile: profileOps(eye), streak: { dot: still[eye]!, pulses: level[eye].pulses, step: pulseStep(t.hz, clockHz),
                maxPx: Math.min(g.reachPx - 3, ladderBoundPx(t.hz, t.ampV, g.pxPerV)), seed: seedOf(eye, t, reads[eye]) } };
            }, ({ role: { eye } }, result, raster) => {
              if (!result.streak || !raster) return;
              reads[eye].push(result.streak);
              const { box } = geometry[eye];
              const crop = crops[eye].get(tones[eye].hz) ?? new Uint16Array(box.width * box.height);
              for (let y = 0; y < box.height; y++)
                crop.set(raster.pixels.subarray((box.y + y) * raster.width + box.x, (box.y + y) * raster.width + box.x + box.width), y * box.width);
              crops[eye].set(tones[eye].hz, crop);
            }, () => run.every(eye => reads[eye].length >= LADDER.framesPerTone), STEP_LIMIT_MS);
          } catch (error) {
            if (!(error as { refused?: boolean }).refused) throw error;
            // The planner refused the list: once more at 0.8 of the amplitude, then the tone stays refused.
            for (const eye of run) {
              if (refusals === 0) tones[eye].ampV *= 0.8; else tones[eye].state = "refused";
            }
            if (refusals++ === 0) continue;
            break;
          }
          for (const eye of run) Object.assign(tones[eye], toneOfReads(reads[eye]));
          // Frames that pin or disagree fly once more; then the tone stays out of the fit.
          const again = run.filter(eye => tones[eye].state === "pinned" || tones[eye].state === "unsteady");
          if (reflown || !again.length) break;
          reflown = true;
          run = again;
        }
        for (const eye of flying) this.ladderThumbs[`${eye}${axis}`] ??= [null, null, null];
        publish();
      };
      for (const hz of LADDER.coarseHz) await flyTone(Object.fromEntries(ready.map(eye => [eye, hz])), false);
      const peaks = Object.fromEntries(ready.map(eye => [eye, coarsePeak(entry(eye, axis).tones, entry(eye, axis).dotWidthPx ?? 0)])) as Record<LiveEye, number | null>;
      for (const eye of ready) {
        entry(eye, axis).coarseHz = peaks[eye];
        if (peaks[eye] === null) entry(eye, axis).issue = "No resonance in the coarse tones";
        this.ladderThumb(eye, axis, geometry[eye].box, crops[eye], peaks[eye]);
      }
      const fine = Object.fromEntries(ready.map(eye => [eye, peaks[eye] === null ? [] : fineTones(peaks[eye]!)])) as Record<LiveEye, number[]>;
      const steps = Math.max(0, ...ready.map(eye => fine[eye].length));
      for (let i = 0; i < steps; i++)
        await flyTone(Object.fromEntries(ready.flatMap(eye => fine[eye][i] === undefined ? [] : [[eye, fine[eye][i]]])), true);
      for (const eye of ready) {
        const l = entry(eye, axis);
        if (peaks[eye] === null) continue;
        try { l.fit = fitLadder(l.tones, l.dotWidthPx ?? 0); }
        catch (error) { l.issue = (error as Error).message; }
        // A failed fit has no f₀: the brightest steady read stands for the peak.
        const brightest = l.tones.filter(t => t.state === "ok" && t.amplitudePx !== null)
          .reduce<LadderTone | null>((a, t) => !a || t.amplitudePx! / t.ampV > a.amplitudePx! / a.ampV ? t : a, null);
        this.ladderThumb(eye, axis, geometry[eye].box, crops[eye], l.fit && !l.fit.failed ? l.fit.resonanceHz.value : brightest?.hz ?? peaks[eye]);
      }
      publish();
    }
    await this.useFlashGain(eyes);
  }

  /** Three streaks per eye and axis: the lowest coarse tone, the tone
   *  nearest the peak (none while there is none) and the highest, each
   *  on one shared box and brightness scale (streakThumbs). */
  private ladderThumb(eye: LiveEye, axis: Axis, box: { width: number; height: number }, crops: Map<number, Uint16Array>, peakHz: number | null) {
    const l = this.ladder.find(t => t.eye === eye && t.axis === axis)!;
    const read = l.tones.filter(t => crops.has(t.hz) && t.amplitudePx !== null);
    const nearest = peakHz === null ? null : read.filter(t => t.state === "ok").reduce<LadderTone | null>((a, t) =>
      !a || Math.abs(t.hz - peakHz) < Math.abs(a.hz - peakHz) ? t : a, null);
    const coarse = LADDER.coarseHz;
    const picks = [read.find(t => t.hz === coarse[0]) ?? null, nearest, read.find(t => t.hz === coarse[coarse.length - 1]) ?? null];
    const thumbs = this.ladderThumbs[`${eye}${axis}`] = [null, null, null] as (number | null)[];
    const shown = [...picks.entries()].filter((p): p is [number, LadderTone] => !!p[1]);
    const mats = streakThumbs(shown.map(([, tone]) => crops.get(tone.hz)!), box.width, box.height);
    for (const [k, [slot, tone]] of shown.entries()) {
      this.s.frame(`res${eye}${axis}${slot}`, mats[k], { tCapture: Date.now() });
      thumbs[slot] = tone.hz;
    }
    this.s.telemetry({ resonanceThumbs: { ...this.ladderThumbs } });
  }

  private fit() {
    const { rig, eyes, blocks, s } = this;
    const settings = this.scanSettings;
    const { tones, issues: toneIssues } = measureTones(blocks, this.flashes, this.rings, settings, rig.dPerVolt);
    const { channels, issues: fitIssues, failures } = fitChannels(tones, eyes, BASELINE_FILTER_HZ * CORNER_PER_SETTING, this.ladder);
    const profileHz: [number, number] = [BASELINE_FILTER_HZ, rig.stored.L?.filter.profileHz[1] ?? 0];
    const records: Partial<Record<LiveEye, EyeRecords>> = {};
    // Ladder failures first: they are why an axis or an eye has no new record.
    const issues = [...failures.map(f => `${f.eye} ${f.axis.toUpperCase()} · Ladder failed: ${f.reason}`), ...toneIssues, ...fitIssues];
    for (const eye of eyes) {
      const stored = rig.stored[eye];
      const failed = Object.fromEntries(failures.filter(f => f.eye === eye).map(f => [f.axis, f.reason])) as Partial<Record<"x" | "y", string>>;
      const { record: measured, missing } = measuredRecord(eye, channels, rig, profileHz, failed);
      if (!measured && missing) issues.push(`${eye} · No record: ${missing}`);
      const band = (axis: "x" | "y") => Math.max(0, ...tones.filter(t => t.eye === eye && t.axis === axis).map(t => t.frequencyHz)) || undefined;
      const axes = measured && compareRecords(stored, measured, { x: band("x"), y: band("y") }, failed);
      const refined = measured && axes && recordToWrite(stored, measured, axes);
      records[eye] = { stored: stored && plain(stored), measured: measured && plain(measured),
        refined: refined && plain(refined),
        axes: axes ?? null,
        provisional: !stored && !!measured && (provisional(measured) || channels.some(c => c.eye === eye && c.provisional)) };
    }
    // One eye without a record blocks only that eye; the Fit fails when no eye has one.
    const status = eyes.some(eye => records[eye]?.measured) ? "draft" as const : "rejected" as const;
    if (status === "rejected") for (const eye of eyes) if (records[eye]) records[eye] = { ...records[eye]!, axes: null, refined: null };
    this.result = { schema: "fovea.mirror-dynamics/v3", status,
      measured: new Date().toISOString(), rig: { ...rig.identity }, settings: this.settings, measuredHz: this.hz,
      center: this.pose, blocks, tones, channels, issues, records,
      observations: { flashes: this.flashes, rings: this.rings } };
    s.telemetry({ tones, result: this.result });
    return this.result.status === "draft";
  }

  private async verify() {
    const { rig, settings, eyes, signal, s } = this;
    const records = this.result?.records;
    if (!records) throw new Error("Fit the records first");
    // Verify flies what Save could leave on the controller: measured axes Save
    // could write, stored ones elsewhere.
    const choices = this.choices();
    const candidate = (eye: LiveEye) => {
      const r = records[eye];
      if (!r?.measured) return null;
      return (r.axes ? recordToVerify(r.stored as MirrorRecord | null, r.measured as MirrorRecord, r.axes, choices[eye]) : r.measured) as MirrorRecord;
    };
    this.flown = Object.fromEntries(eyes.flatMap(eye => { const c = candidate(eye); return c ? [[eye, plain(c)]] : []; }));
    const pick = (eye: LiveEye, other: LiveEye) => candidate(eye) ?? rig.stored[eye] ?? candidate(other);
    const pair = [pick("L", "R"), pick("R", "L")] as [MirrorRecord, MirrorRecord];
    const before = rig.stored.L && rig.stored.R ? [rig.stored.L, rig.stored.R] as [MirrorRecord, MirrorRecord] : null;
    const maxPulseUs = Math.min(...eyes.map(eye => this.timing[eye].maxPulseUs));
    const low = verifyLowHz(maxPulseUs);
    const highs = VERIFY_HZ.high.filter(hz => 1e6 / hz <= maxPulseUs);
    const plantOf = (axis: MirrorRecord["x"]): PlantAxis => ({ resonanceHz: boundedValue(axis.resonanceHz), q: boundedValue(axis.q),
      delayUs: 0, filterCornerHz: BASELINE_FILTER_HZ * CORNER_PER_SETTING });
    // The still dot: one pulse at the flashes' gain, its shape independent of the rate.
    const still = Object.fromEntries(eyes.map(eye => [eye, [] as Lit[]])) as Record<LiveEye, Lit[]>;
    await this.useFlashGain(eyes);
    const restPlan: Plan<{ eye: LiveEye }> = { visits: [], roles: new Map() };
    for (const [id, eye] of eyes.entries()) {
      restPlan.visits.push({ id, eye, cameras: [eye], settleUs: this.settledTiming[eye].readoutUs, dwellUs: onePulseUs(this.hz),
        target: { volts: this.center[eye] } });
      restPlan.roles.set(id, { eye });
    }
    await this.expose(restPlan, role => this.ringOps(role.eye), ({ role: { eye } }, result, raster) => {
      const lit = this.ringSpread(eye, raster, result);
      if (lit.spread) still[eye].push(lit.spread);
    }, () => eyes.every(eye => still[eye].length >= VERIFY_RINGS), STEP_LIMIT_MS);
    const ringsAt = async (hz: number, model: [MirrorRecord, MirrorRecord] | null, composite: boolean) => {
      if (model) for (const eye of eyes) {
        const record = model[eye === "L" ? 0 : 1];
        assertCompensatedWithin(this.center[eye], settings.amplitudeV, hz, [plantOf(record.x), plantOf(record.y)], rig.envelopeV);
      }
      rig.useMirror(model);
      // A ring's measured radius follows its brightness, so one ring holds exposures of one level only:
      // a level change mid-pass starts its count again.
      const rings = Object.fromEntries(eyes.map(eye => [eye, [] as Lit[]])) as Record<LiveEye, Lit[]>;
      const levels: Partial<Record<LiveEye, string>> = {};
      await this.levelledRings(eyes, () => verifyVisits(settings, hz, this.center, this.ringTiming, rig.nowNs()), role => role.eye,
        (eye, lit) => {
          const level = this.ringLevel(eye);
          if (levels[eye] !== level) { levels[eye] = level; rings[eye] = []; }
          rings[eye].push(lit.spread as Lit);
        }, live => live.every(eye => rings[eye].length >= VERIFY_RINGS), STEP_LIMIT_MS, 1e6 / hz, composite,
        `verify ${hz} Hz ${model ? "compensated" : "plain"}`);
      const measured = Object.fromEntries(eyes.map(eye => {
        const rests = still[eye];
        if (!rings[eye].length || !rests.length) return [eye, null];
        const dot = { sxx: medianOf(rests.map(r => r.sxx)), syy: medianOf(rests.map(r => r.syy)), sxy: medianOf(rests.map(r => r.sxy)) };
        const ellipses = rings[eye].map(ring => ellipseOf({ x: ring.x, y: ring.y, sxx: Math.max(0, ring.sxx - dot.sxx),
          syy: Math.max(0, ring.syy - dot.syy), sxy: ring.sxy - dot.sxy }));
        return [eye, verifyRing(ellipses, hz)];
      })) as Record<LiveEye, VerifyRing | null>;
      return { rings: measured, levels };
    };
    const after: Record<LiveEye, VerifyRing[]> = { L: [], R: [] }, previous: Record<LiveEye, VerifyRing[]> = { L: [], R: [] };
    const frequencies: number[] = [];
    let refused = false;
    const zooms = Object.fromEntries(eyes.map(eye => [eye, this.ringZoom(eye, VERIFY_FILL, ZOOM_WIDTH, ZOOM_HEIGHT)])) as
      Record<LiveEye, Zoom | null>;
    try {
      for (const eye of eyes) this.work.beginSweep(eye, zooms[eye]);
      const collect = (into: Record<LiveEye, VerifyRing[]>, rings: Record<LiveEye, VerifyRing | null>) => {
        for (const eye of eyes) if (rings[eye]) into[eye].push(rings[eye]!);
      };
      // Each rate flies both records in turn, first one then the other, so drift and the order cancel in their
      // difference. Levelling may brighten the second pass after a dim first one: the first then flies again at
      // the second's level, so both rings of a rate share gain, exposure and arcs.
      const both = async (hz: number) => {
        const newFirst = frequencies.length % 2 === 0;
        const [one, other] = newFirst ? [pair, before] : [before, pair];
        const first = await ringsAt(hz, one, newFirst);
        const second = await ringsAt(hz, other, !newFirst);
        for (let again = 0; again < VERIFY_RELEVEL_TRIES; again++) {
          const unlike = eyes.filter(eye => first.levels[eye] !== second.levels[eye]);
          if (!unlike.length) break;
          const refly = await ringsAt(hz, one, newFirst);
          for (const eye of unlike) { first.rings[eye] = refly.rings[eye]; first.levels[eye] = refly.levels[eye]; }
        }
        collect(after, newFirst ? first.rings : second.rings);
        collect(previous, newFirst ? second.rings : first.rings);
        frequencies.push(hz);
      };
      for (const hz of low === null ? [VERIFY_HZ.middle[0]] : [low, VERIFY_HZ.middle[0]]) await both(hz);
      refused = true;
      for (const hz of highs) {
        try {
          await both(hz);
          refused = false;
          break;
        } catch (error) {
          if (!(error as { refused?: boolean }).refused) throw error;
        }
      }
      for (const eye of eyes) await this.publishEvidence("verify" + eye, eye, "plainWindowFrame", "trailFrame");
    } finally {
      rig.useMirror(null);
    }
    const picture: VerifyPicture = { eyes: {}, frequencies, before: before ? "stored" : "uncompensated" };
    for (const eye of eyes) {
      const { width, height } = rig.size[eye];
      const view: VerifyView = { width, height, scale: this.scale(eye), after: after[eye], before: previous[eye],
        spreadPct: spreadPct(after[eye]), beforeSpreadPct: spreadPct(previous[eye]),
        spreadSdPct: spreadSdPct(after[eye]), beforeSpreadSdPct: spreadSdPct(previous[eye]),
        paired: before ? this.pairedOverFlights(eye, pairedSpread(after[eye], previous[eye])) : null,
        verdict: judgeVerify(after[eye], frequencies, refused), zoom: zooms[eye] };
      picture.eyes[eye] = view;
    }
    s.telemetry({ verify: picture });
    return eyes.every(eye => picture.eyes[eye]?.verdict === "ok");
  }
}

