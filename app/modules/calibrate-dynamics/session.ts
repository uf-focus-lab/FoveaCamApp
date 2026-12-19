// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { setTimeout as sleep } from "node:timers/promises";
import { Protocol } from "core/Controller";
import type { MirrorRecord } from "core/Motion";
import { defineResourceSession } from "@orchestrator/resource-session";
import type { ServerSession } from "@orchestrator/runtime";
import type { PipeBroker } from "@orchestrator/pipe-session";
import type { RawPipeRegistry } from "@orchestrator/raw-pipe";
import { saveToController, storedCalibrationFor } from "@orchestrator/controller-calibration";
import { report } from "@orchestrator/diagnostics";
import { read, update } from "@orchestrator/store-hub";
import { aimMirrors } from "./aim";
import { windowSpread, type SpreadResult, type Spot } from "./analysis";
import { fitPulseClock } from "./clock";
import { BLOCK_FRAMES, calibrateDynamics, type DynamicsResult, type EyeRecords, type Record2 } from "./contract";
import { FrameEvidence } from "./frame-evidence";
import { openHardwareRig } from "./hardware-rig";
import { analyzeFrame } from "./live-camera";
import { BASELINE_FILTER_HZ, BASELINE_SETTLE_US, CORNER_PER_SETTING, magnitude, NOMINAL_MIRROR, provisional, refineRecord, response,
  type PlantAxis } from "./plant";
import {
  AXES_EXPOSURES, aimPassed, aimSituation, aimRoom, gainStep, aimTolerancePx, axesVisits, cellReason, ellipseOf, judgeAxes, judgePattern, judgeSight,
  judgeVerify, lockedSteps, PATTERN_GOALS, patternNeedV, rayToEdge, smearCentre, smearRoom, type SweepRoom, patternProbeV, patternProbeVisits, patternSmearVisits, patternSweep, spreadPct,
  staticDotPx, type PatternRole, type PatternSweep, type Unresolved, STEPS, verifyLowHz, verifyVisits,
  VERIFY_HZ, VERIFY_RINGS, type AimPicture, type AimView, type AxesPicture, type AxesRole, type PatternPicture,
  type PathSample, type PatternView, type Zoom, zoomAround, type Pt, type ScanCell, type StepId, type VerifyPicture, type VerifyRing, type VerifyView, type View,
} from "./procedure";
import { assertCompensatedWithin, commandedReach, type Exposure, type EyeTiming, type FrameAnalysis, type Rig } from "./rig";
import type { DynamicsRaster } from "./types";
import { openSimRig } from "./sim-rig";
import {
  blockVisits, fitChannels, FLASHES_PER_BLOCK, LIVE_EYES, measureTones, measurementEyes, NEUTRAL, RINGS_PER_BLOCK,
  DEFAULT_LIVE_SETTINGS, studyBlocks, validateLiveSettings, type Block, type ChannelFit, type FlashObservation, type LiveEye, type LiveSettings,
  type RingObservation, type VoltagePair,
} from "./study";

const AIM_PERIOD_MS = 200;
/** Published size of a zoomed step picture and of a Scan cell, px. */
const ZOOM_WIDTH = 480, ZOOM_HEIGHT = 360;
const CELL_WIDTH = 160, CELL_HEIGHT = 120;
/** Fraction of a zoomed picture the drive's reach fills. */
const AXES_FILL = 0.6, VERIFY_FILL = 0.65, CELL_FILL = 0.6;
/** Image px per drive volt when nothing measured it yet. */
const DEFAULT_PX_PER_V = 30;
/** Rounding a reported command may show past the limit, volts. */
const COMMAND_SLACK_V = 0.01;
const EYE_LABEL: Record<LiveEye, string> = { L: "Left", R: "Right" };
const boundedValue = (b: MirrorRecord["x"]["q"]) => typeof b === "number" ? b : b.value;
/** Frames before a gain change shows. */
const GAIN_SETTLE_MS = 250;
const GAIN_ROUNDS = 8;
const AIM_LIMIT_MS = 180_000;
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

function explain(e: unknown) { return e instanceof Error ? e.message : String(e); }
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
const cleanSpot = (spots: Spot[]) => spots.length === 1 && !spots[0].rejection ? spots[0] : null;

/** The mirror record of one eye from its fitted axes. Gain comes from the
 *  steering fit, else the stored record; limits from the stored record. */
function measuredRecord(eye: LiveEye, channels: ChannelFit[], rig: Rig, profileHz: [number, number]): MirrorRecord | null {
  const stored = rig.stored[eye];
  const x = channels.find(c => c.eye === eye && c.axis === "x"), y = channels.find(c => c.eye === eye && c.axis === "y");
  if (!x || !y) return null;
  const gain = (axis: "x" | "y") => rig.steeringGain(eye, axis) ?? stored?.[axis].gainRadPerVolt;
  const gx = gain("x"), gy = gain("y");
  if (gx === undefined || gy === undefined) return null;
  const voltageLimit = stored?.voltageLimit ?? rig.voltageLimit;
  const axis = (fit: ChannelFit, g: typeof gx, a: "x" | "y") => ({
    resonanceHz: fit.resonanceHz, q: fit.q, gainRadPerVolt: g, delayUs: fit.delayUs,
    tiltLimitRad: stored?.[a].tiltLimitRad ?? (typeof g === "number" ? g : g.value) * voltageLimit,
  });
  return {
    x: axis(x, gx, "x"), y: axis(y, gy, "y"),
    filter: { model: "bessel5", measuredHz: BASELINE_FILTER_HZ, profileHz, cornerPerSetting: CORNER_PER_SETTING },
    voltageLimit,
    slewVoltsPerMs: stored?.slewVoltsPerMs ?? Protocol.Limits.SLEW_D_PER_MS / Protocol.Limits.D_PER_VOLT,
  };
}

type Run = { abort: AbortController; promise: Promise<void>; intents: Intent[]; wake: (() => void) | null };

export default function calibrateDynamicsSession(broker: PipeBroker, rawPipes: RawPipeRegistry,
                                                 openSim: (settings: LiveSettings) => Promise<Rig> = settings =>
                                                   openSimRig(settings, { fault: settings.simFault, paceMs: 2 })) {
  return defineResourceSession("calibrate-dynamics", calibrateDynamics, s => {
    let available = false;
    let fault = false;
    let run: Run | undefined;
    let steps = lockedSteps();
    let step: StepId | null = null;
    let busy = false;
    let result: DynamicsResult | null = null;
    const reset = () => s.resetTelemetry(["preparedAt", "phase", "message", "settings", "rig", "stored", "steps", "step",
      "busy", "aim", "pattern", "axes", "blocks", "cells", "tones", "result", "verify", "saved"]);

    const mark = (id: StepId, state: typeof steps[StepId]) => {
      steps = { ...steps, [id]: state };
      s.telemetry({ steps });
    };
    const enter = (id: StepId) => {
      step = id;
      busy = true;
      steps = { ...steps, [id]: "active" };
      for (const later of STEPS.slice(STEPS.indexOf(id) + 1)) steps[later] = "locked";
      s.telemetry({ step, busy, steps, message: "" });
    };

    async function nextIntent(task: Run): Promise<Intent> {
      const { signal } = task.abort;
      while (!task.intents.length) {
        signal.throwIfAborted();
        await new Promise<void>((resolve, reject) => {
          task.wake = resolve;
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
        task.wake = null;
      }
      return task.intents.shift()!;
    }

    async function execute(settings: LiveSettings, task: Run) {
      const { signal } = task.abort;
      const eyes = measurementEyes(settings.eye);
      let rig: Rig | null = null;
      let message = "";
      try {
        rig = settings.source === "sim" ? await openSim(settings) : await openHardwareRig(settings, broker, rawPipes, signal,
          identity => s.telemetry({ rig: identity }));
        const opened = rig;
        s.telemetry({ phase: "running", rig: { ...opened.identity },
          stored: opened.stored.L && opened.stored.R ? { L: plain(opened.stored.L), R: plain(opened.stored.R) } : null });
        const evidence = Object.fromEntries((["L", "R", "C"] as const).map(view =>
          [view, new FrameEvidence(opened.size[view].width, opened.size[view].height, opened.size[view].max)])) as
          Record<View, FrameEvidence>;
        const procedure = new Procedure(opened, settings, eyes, evidence, signal, s);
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
        const timing = await opened.arm(signal);
        procedure.prepare(pose, timing);
        let current: StepId = "pattern";
        let only: { eye: LiveEye; block: number } | undefined;
        for (;;) {
          enter(current);
          let passed = false;
          try {
            passed = await procedure.run(current, only);
          } catch (error) {
            if (signal.aborted) throw error;
            s.telemetry({ message: explain(error) });
          }
          result = procedure.result;
          busy = false;
          mark(current, passed ? "passed" : "failed");
          s.telemetry({ busy });
          if (current === "verify" && passed) break;
          const intent = await nextIntent(task);
          only = intent.kind === "rerun" ? { eye: intent.eye, block: intent.block } : undefined;
          current = intent.kind === "advance" ? STEPS[STEPS.indexOf(current) + 1] : intent.kind === "rerun" ? "scan" : current;
          pose = procedure.pose;
        }
      } catch (error) {
        if (!signal.aborted || !(error instanceof Error) || error.name !== "AbortError") message = explain(error);
        if (!signal.aborted && step && steps[step] === "active") mark(step, "failed");
      } finally {
        busy = false;
        if (rig) {
          s.telemetry({ phase: "restoring", busy });
          try { await rig.close(); }
          catch (error) {
            fault = true;
            message = explain(error);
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

    function remember(settings: LiveSettings) {
      const { source: _source, simFault: _fault, ...kept } = settings;
      s.telemetry({ preferred: { ...kept } });
      void update(PREFERENCES, kept).catch(error =>
        report("calibrate-dynamics", "Settings could not be saved: " + explain(error), "warning"));
    }

    return {
      activate(scope) {
        available = true;
        fault = false;
        void read(PREFERENCES, null).then(stored => {
          const preferred = readPreferences(stored);
          if (preferred) s.telemetry({ preferred });
        }).catch(() => {});
        scope.defer(async () => {
          available = false;
          await stop();
        });
      },
      idle: reset,
      busy: () => run ? "mirror calibration in progress" : null,
      commands: {
        prepare(settings) {
          if (!available || run || fault) throw new Error("Mirror calibration is unavailable");
          validateLiveSettings(settings);
          remember(settings);
          reset();
          steps = lockedSteps();
          step = "aim";
          result = null;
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
        stop,
        async save({ eyes, provisional: anyway }) {
          const current = result;
          if (!current) throw new Error("No measurement to save");
          if (current.settings.source === "sim") throw new Error("A simulated run is not saved");
          const verified = steps.verify === "passed";
          if (!verified && !(anyway && steps.fit === "passed")) throw new Error("Verify the records before saving");
          const picked = eyes.flatMap(eye => {
            const record = current.records[eye]?.refined;
            return record ? [{ kind: "mirror" as const, role: eye, camera: current.rig.cameraSerials[eye],
              record: record as unknown as MirrorRecord }] : [];
          });
          if (!picked.length) throw new Error("No mirror record to save");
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
  /** The aim spot and image px per volt Pattern's probes measured. */
  private probe: Partial<Record<LiveEye, { spot: Pt; pxPerV: number }>> = {};

  constructor(private readonly rig: Rig, private readonly settings: LiveSettings, private readonly eyes: readonly LiveEye[],
              private readonly evidence: Record<View, FrameEvidence>, private readonly signal: AbortSignal,
              private readonly s: Telemetry) {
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
    return this.evidence[eye].scale;
  }

  /** Live until the operator advances: each view against its tolerance ring. */
  async aim(task: { abort: AbortController }, intent: () => "retry" | "advance" | undefined,
            report: (state: "active" | "passed" | "failed", measuring: boolean) => void): Promise<VoltagePair> {
    const { rig, settings, eyes, signal, s } = this;
    const auto = settings.autoAlign !== false;
    const autoGain = settings.autoGain !== false;
    const picture: AimPicture = { views: {}, pose: null, search: null, limitV: rig.envelopeV, gainDb: {}, wideDetail: null,
      room: {}, situation: null };
    const publish = () => {
      picture.situation = aimSituation(picture, eyes, auto && picture.views.C !== undefined);
      for (const eye of eyes) {
        picture.gainDb[eye] = rig.gainDb[eye];
        if (picture.pose) picture.room[eye] = aimRoom(picture.pose[eye === "L" ? "left" : "right"], rig.envelopeV, settings.amplitudeV);
      }
      s.telemetry({ aim: { ...picture, views: { ...picture.views }, gainDb: { ...picture.gainDb }, room: { ...picture.room } } });
    };
    const sample = (eye: LiveEye, fresh = false): AimView | undefined => {
      const raster = rig.preview(eye);
      if (!raster) return fresh ? undefined : picture.views[eye];
      const { width, height } = rig.size[eye];
      const analysis = analyzeFrame(raster, settings.thresholdPct);
      const view = judgeSight(analysis, raster.max, { width, height, scale: this.scale(eye) },
        aimTolerancePx(width, height, auto), fresh ? undefined : picture.views[eye]);
      this.evidence[eye].observeAlignment(raster.pixels);
      s.frame("aim" + eye, this.evidence[eye].alignmentFrame()!, { tCapture: Date.now() });
      return view;
    };
    const tuned: Partial<Record<LiveEye, number>> = {};
    /** One gain step toward an unclipped spot well above the noise. */
    const tune = async (eye: LiveEye, view: AimView | undefined) => {
      if (!autoGain || !view || performance.now() < (tuned[eye] ?? 0)) return false;
      const step = gainStep(view);
      const range = rig.gainRange[eye], now = rig.gainDb[eye];
      const to = Math.min(range.max, Math.max(range.min, now + step));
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
      while (pending) {
        for (const eye of eyes) {
          const view = sample(eye);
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
          const view = sample(eye, true);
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
      await hold(NEUTRAL);
      await level();
      if (!auto) return NEUTRAL;
      picture.search = "searching";
      const wide = await live(rig.locateWide(signal));
      const { width, height } = rig.size.C;
      picture.views.C = { width, height, scale: this.scale("C"), tolerancePx: null, spot: wide.spot && { x: wide.spot.x, y: wide.spot.y },
        candidates: wide.candidates, faint: null, level: null, edge: null, rejection: wide.rejection, inside: !!wide.spot,
        stable: wide.spot ? 1 : 0 };
      picture.wideDetail = wide.detail || null;
      if (wide.raster) {
        this.evidence.C.observeAlignment(wide.raster.pixels);
        s.frame("aimC", this.evidence.C.alignmentFrame()!, { tCapture: Date.now() });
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
            const view = sample(eye, true);
            if (view) views[eye] = picture.views[eye] = view;
          }
          publish();
          if (eyes.every(eye => views[eye]?.spot)) break;
        }
        return views;
      });
      picture.search = found.search;
      if (found.search !== "aimed") await hold(NEUTRAL);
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
    for (;;) {
      task.abort.signal.throwIfAborted();
      if (performance.now() > deadline) throw new Error("Aim timed out. Prepare the rig again.");
      for (const eye of eyes) {
        const view = sample(eye);
        if (view) picture.views[eye] = view;
        await tune(eye, picture.views[eye]);
      }
      const passed = aimPassed(picture, eyes, auto);
      const failed = eyes.some(eye => picture.views[eye]?.rejection) || picture.situation !== null ||
        (auto && (!picture.views.C?.spot || picture.search === "not-found" || picture.search === "outside-limit"));
      report(passed ? "passed" : failed ? "failed" : "active", false);
      publish();
      const next = intent();
      if (next === "advance" && passed) return this.pose;
      if (next === "retry") await restart();
      await sleep(AIM_PERIOD_MS, undefined, { signal });
    }
  }

  private async pattern() {
    const { rig, settings, eyes, signal, s } = this;
    const probeV = { L: patternProbeV(this.center.L, rig.envelopeV, settings.amplitudeV),
      R: patternProbeV(this.center.R, rig.envelopeV, settings.amplitudeV) };
    type Got = { low: Pt[]; high: Pt[]; lowSpot?: Spot; highSpot?: Spot; smears: number;
      smear: { spots: Spot[]; riseUs: number; fallUs: number; mirror: PathSample[]; pixels: Uint16Array } | null; clock: number };
    const got = Object.fromEntries(eyes.map(eye => [eye, { low: [], high: [], smears: 0, smear: null, clock: 0 } as Got])) as Record<LiveEye, Got>;
    const clockRows: { riseUs: number; fallUs: number; lit: boolean }[] = [];
    const take = ({ role: { eye, role }, analysis, side: exposure, raster }: Exposure<{ eye: LiveEye; role: PatternRole }>) => {
      const g = got[eye];
      if (role === "low" || role === "high") {
        const spot = cleanSpot(analysis.spots);
        if (spot) { g[role].push(spot); g[role === "low" ? "lowSpot" : "highSpot"] = spot; }
      } else if (role === "smear") {
        const frame = analysis.spots.length ? raster() : null;
        if (!frame) return;
        g.smears++;
        g.smear = { spots: analysis.spots, riseUs: exposure.riseUs, fallUs: exposure.fallUs, mirror: exposure.mirror,
          pixels: frame.pixels.slice() };
      } else {
        g.clock++;
        clockRows.push({ riseUs: exposure.riseUs, fallUs: exposure.fallUs,
          lit: analysis.spots.length > 0 && !analysis.spots.some(spot => spot.rejection) });
      }
    };
    await rig.expose(patternProbeVisits(settings, this.center, probeV, this.readout), take,
      () => eyes.every(eye => got[eye].low.length >= PATTERN_GOALS.low && got[eye].high.length >= PATTERN_GOALS.high &&
        got[eye].clock >= PATTERN_GOALS.clock), signal, STEP_LIMIT_MS);
    let clockHz: number | null = null;
    try { clockHz = fitPulseClock(clockRows, settings.hz, settings.dutyPct).hz; } catch { clockHz = null; }

    const views: Partial<Record<LiveEye, PatternView>> = {};
    const sweeps: Partial<Record<LiveEye, PatternSweep>> = {};
    const unresolved: Partial<Record<LiveEye, Unresolved>> = {};
    const scale = {} as Record<LiveEye, { low: Spot; high: Spot }>;
    const rooms: Partial<Record<LiveEye, SweepRoom>> = {};
    const probePxPerV = (eye: LiveEye): Pt | null => {
      const ends = scale[eye];
      return ends ? { x: (ends.high.x - ends.low.x) / (2 * probeV[eye]), y: (ends.high.y - ends.low.y) / (2 * probeV[eye]) } : null;
    };
    for (const eye of eyes) {
      const g = got[eye], size = rig.size[eye];
      const low = medianPoint(g.low), high = medianPoint(g.high);
      if (!low || !high || !g.lowSpot || !g.highSpot) {
        views[eye] = { box: { x: 0, y: 0, width: size.width, height: size.height }, ticks: [], dots: [], ends: null,
          measuredHz: null, smearHz: null, sweepGain: null, dutyPct: null, dutyAtMost: false, matched: 0, expected: 0, verdict: "missing", sweep: null, unresolved: null, room: null,
          pxPerV: null };
        continue;
      }
      scale[eye] = { low: { ...g.lowSpot, ...low }, high: { ...g.highSpot, ...high } };
      this.probe[eye] = { spot: { x: (low.x + high.x) / 2, y: (low.y + high.y) / 2 },
        pxPerV: Math.hypot(high.x - low.x, high.y - low.y) / (2 * probeV[eye]) };
      const span = { x: high.x - low.x, y: high.y - low.y }, length = Math.hypot(span.x, span.y);
      const e = { x: span.x / (length || 1), y: span.y / (length || 1) };
      const blur = (spot: Spot) => (spot.sxx ?? 0) * e.x * e.x + 2 * (spot.sxy ?? 0) * e.x * e.y + (spot.syy ?? 0) * e.y * e.y;
      const pxPerV = length / (2 * probeV[eye]), dotPx = staticDotPx([blur(g.lowSpot), blur(g.highSpot)]);
      const aimV = this.center[eye].x, limitV = rig.envelopeV;
      const mid = { x: (low.x + high.x) / 2, y: (low.y + high.y) / 2 }, margin = 2 * dotPx + 8;
      const towardV = (sign: number) => Math.max(0, rayToEdge(mid, { x: sign * e.x, y: sign * e.y }, size) - margin) / pxPerV;
      const frame: [number, number] = [aimV - towardV(-1), aimV + towardV(1)];
      const plan = patternSweep({ pwmHz: settings.hz, pxPerV, dotPx, slewVPerMs: rig.slewVPerMs, filterGain: baselineGain,
        roomV: smearRoom(aimV, limitV, Math.min(towardV(-1), towardV(1))) });
      const neededV = patternNeedV({ pwmHz: settings.hz, pxPerV, dotPx, filterGain: baselineGain });
      if ("limit" in plan) unresolved[eye] = plan;
      else sweeps[eye] = { ...plan, centerV: smearCentre(aimV, limitV, plan.amplitudeV) };
      const sweep = sweeps[eye];
      const neededAt = smearCentre(aimV, limitV, Math.min(neededV, limitV));
      rooms[eye] = { limitV, aimV, frameV: frame, neededV, neededSpanV: [neededAt - neededV, neededAt + neededV],
        spanV: sweep ? [sweep.centerV - sweep.amplitudeV, sweep.centerV + sweep.amplitudeV] : null };
    }
    if (Object.keys(sweeps).length) {
      const live = eyes.filter(eye => sweeps[eye]);
      try {
        await rig.expose(patternSmearVisits(sweeps, this.center, this.settle, rig.nowNs()), take,
          () => live.every(eye => got[eye].smears >= PATTERN_GOALS.smear), signal, STEP_LIMIT_MS);
      } catch (error) {
        if (!(error as { refused?: boolean }).refused) throw error;
        for (const eye of live) {
          unresolved[eye] = { limit: "speed", suggestedHz: Math.floor(0.7 * settings.hz / 10) * 10 };
          delete sweeps[eye];
          if (rooms[eye]) rooms[eye]!.spanV = null;
        }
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
          room: rooms[eye] ?? null, pxPerV: probePxPerV(eye) };
        continue;
      }
      const view = judgePattern({ hz: settings.hz, dutyPct: settings.dutyPct, size, sweepGain: baselineGain(sweep.hz), clockHz,
        low: { spot: ends.low, volts: this.center[eye].x - probeV[eye] },
        high: { spot: ends.high, volts: this.center[eye].x + probeV[eye] },
        smear: { spots: g.smear.spots, riseUs: g.smear.riseUs, fallUs: g.smear.fallUs, mirror: g.smear.mirror } });
      const withSweep = { ...view, sweep, room: rooms[eye] ?? null, pxPerV: probePxPerV(eye) };
      views[eye] = view.verdict === "ok" && clockHz === null ? { ...withSweep, verdict: "clock" } : withSweep;
      s.frame("pattern" + eye, this.evidence[eye].crop(g.smear.pixels, view.box), { tCapture: Date.now() });
    }
    const picture: PatternPicture = { eyes: views, clockHz };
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
    for (const eye of eyes) this.evidence[eye].beginSweep(zooms[eye]);
    await rig.expose({ visits, roles }, ({ role: { eye, role }, analysis }) => {
      const spot = cleanSpot(analysis.spots);
      if (spot) got[eye][role].push(spot);
    }, () => eyes.every(eye => (["rest", "x", "y"] as const).every(role => got[eye][role].length >= AXES_EXPOSURES)),
    signal, STEP_LIMIT_MS, (eye, raster, analysis) => this.evidence[eye].observeScan(raster.pixels, cleanSpot(analysis.spots)?.peak));
    const picture: AxesPicture = { eyes: {}, stepV };
    for (const eye of eyes) {
      const { width, height } = rig.size[eye];
      picture.eyes[eye] = { ...judgeAxes({ rest: medianPoint(got[eye].rest), x: medianPoint(got[eye].x), y: medianPoint(got[eye].y),
        stepV, amplitudeV: settings.amplitudeV, expected: rig.expectedSteps(eye, this.center[eye]),
        size: { width, height, scale: this.scale(eye) } }), zoom: zooms[eye] };
      const frame = this.evidence[eye].windowFrame();
      if (frame) s.frame("axes" + eye, frame, { tCapture: Date.now() });
      const view = picture.eyes[eye];
      if (view?.rest && view.pxPerV.x && view.pxPerV.y) this.trail[eye] = { rest: view.rest, pxPerV: { x: view.pxPerV.x, y: view.pxPerV.y } };
    }
    s.telemetry({ axes: picture });
    return eyes.every(eye => picture.eyes[eye]?.verdict === "ok");
  }

  /** A ring exposure's light within twice the drive's reach of the aim spot:
   *  the lit scene elsewhere in a long exposure is not the trail. */
  private ringSpread(eye: LiveEye, raster: DynamicsRaster | null, analysis: FrameAnalysis): SpreadResult {
    const trail = this.trail[eye];
    if (!trail || !raster) return analysis.spread ? { spread: analysis.spread } : { invalid: analysis.spreadInvalid ?? "No ring exposure" };
    const a = this.settings.amplitudeV, k = trail.pxPerV;
    const reach = { x: a * (Math.abs(k.x.x) + Math.abs(k.y.x)), y: a * (Math.abs(k.x.y) + Math.abs(k.y.y)) };
    const half = { x: 2 * reach.x + RING_MARGIN_PX, y: 2 * reach.y + RING_MARGIN_PX };
    return windowSpread(raster, { x0: trail.rest.x - half.x, y0: trail.rest.y - half.y, x1: trail.rest.x + half.x, y1: trail.rest.y + half.y },
      this.settings.thresholdPct);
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
        Object.assign(cellOf(eye, index), { state: "running", reason: null, flashes: 0, rings: 0 });
        this.evidence[eye].beginSweep(this.cellZoom(eye));
      }
      this.publishCells();
      const scoped = { ...settings, eye: runEyes.length === 2 ? "both" as const : runEyes[0] };
      const short = new Set<LiveEye>();
      for (const kind of ["flash", "ring"] as const) {
        const plan = blockVisits(block, index, scoped, this.center, this.settledTiming, rig.nowNs(), kind === "ring");
        const waiting = runEyes.filter(eye => !short.has(eye) && plan.visits.some(v => v.eye === eye));
        if (!waiting.length) continue;
        const goal = kind === "flash" ? FLASHES_PER_BLOCK : RINGS_PER_BLOCK;
        const tally = (eye: LiveEye) => kind === "flash" ? counts[eye].flashes : counts[eye].rests ? counts[eye].rings : 0;
        const complete = await rig.expose(plan, ({ exposureId, role, side: exposure, analysis, raster }) => {
          if ((role.kind === "rest" ? "ring" : role.kind) !== kind || !counts[role.eye]) return;
          const c = counts[role.eye];
          const spot = analysis.spots.length === 1 ? analysis.spots[0] : undefined;
          if (kind === "flash") {
            const invalid = analysis.spots.length > 1 ? "Multiple bright regions" : spot?.rejection === "edge"
              ? "LED touches the frame edge" : spot?.rejection === "saturated" ? "LED is saturated" : undefined;
            if (spot?.rejection === "edge") c.edge++;
            if (spot?.rejection === "saturated") c.saturated++;
            this.flashes.push({ eye: role.eye, block: index, exposureId, riseUs: exposure.riseUs, fallUs: exposure.fallUs,
              spot, invalid, segments: exposure.segments });
            if (!invalid && spot) c.flashes++;
          } else {
            const periods = Math.round((exposure.fallUs - exposure.riseUs) * block.frequencyHz / 1e6);
            const lit = this.ringSpread(role.eye, raster(), analysis);
            const rest = role.kind === "rest";
            this.rings.push({ eye: role.eye, block: index, exposureId, periods, spread: lit.spread ?? null, invalid: lit.invalid, rest });
            if (lit.spread) c[rest ? "rests" : "rings"]++;
          }
          Object.assign(cellOf(role.eye, index), { flashes: c.flashes, rings: c.rings });
        }, () => waiting.every(eye => tally(eye) >= goal), signal, BLOCK_LIMIT_MS,
        (eye, raster, analysis) => this.evidence[eye].observeScan(raster.pixels, cleanSpot(analysis.spots)?.peak));
        if (!complete) for (const eye of waiting) if (tally(eye) < goal) {
          short.add(eye);
          Object.assign(cellOf(eye, index), { state: "rejected",
            reason: cellReason(counts[eye], { flashes: FLASHES_PER_BLOCK, rings: RINGS_PER_BLOCK }) });
        }
        this.publishCells();
      }
      for (const eye of runEyes) {
        if (!short.has(eye)) cellOf(eye, index).state = "good";
        const frame = this.evidence[eye].windowFrame() ?? this.evidence[eye].trailFrame();
        if (frame) s.frame("cell" + index + eye, frame, { tCapture: Date.now() });
      }
      this.publishCells();
      s.telemetry({ tones: measureTones(blocks, this.flashes, this.rings, settings, rig.dPerVolt).tones });
    }
    return this.cells.every(cell => cell.state === "good");
  }

  private fit() {
    const { rig, eyes, blocks, s } = this;
    const settings = this.scanSettings;
    const { tones, issues: toneIssues } = measureTones(blocks, this.flashes, this.rings, settings, rig.dPerVolt);
    const { channels, issues: fitIssues } = fitChannels(tones, eyes, BASELINE_FILTER_HZ * CORNER_PER_SETTING);
    const profileHz: [number, number] = [BASELINE_FILTER_HZ, rig.stored.L?.filter.profileHz[1] ?? 0];
    const records: Partial<Record<LiveEye, EyeRecords>> = {};
    const issues = [...toneIssues, ...fitIssues];
    for (const eye of eyes) {
      const stored = rig.stored[eye];
      const measured = measuredRecord(eye, channels, rig, profileHz);
      if (!measured && channels.some(c => c.eye === eye)) issues.push(eye + " · Needs a steering calibration or a stored record for the gain");
      const refined = measured && refineRecord(stored, measured);
      records[eye] = { stored: stored && plain(stored), measured: measured && plain(measured),
        refined: refined && plain(refined),
        provisional: !!refined && (provisional(refined) || channels.some(c => c.eye === eye && c.provisional)) };
    }
    this.result = { schema: "fovea.mirror-dynamics/v3", status: eyes.every(eye => records[eye]?.refined) ? "draft" : "rejected",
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
    const candidate = (eye: LiveEye) => (records[eye]?.refined ?? null) as MirrorRecord | null;
    const pick = (eye: LiveEye, other: LiveEye) => candidate(eye) ?? rig.stored[eye] ?? candidate(other);
    const pair = [pick("L", "R"), pick("R", "L")] as [MirrorRecord, MirrorRecord];
    const before = rig.stored.L && rig.stored.R ? [rig.stored.L, rig.stored.R] as [MirrorRecord, MirrorRecord] : null;
    const maxPulseUs = Math.min(...eyes.map(eye => this.timing[eye].maxPulseUs));
    const low = verifyLowHz(maxPulseUs);
    const highs = VERIFY_HZ.high.filter(hz => 1e6 / hz <= maxPulseUs);
    const plantOf = (axis: MirrorRecord["x"]): PlantAxis => ({ resonanceHz: boundedValue(axis.resonanceHz), q: boundedValue(axis.q),
      delayUs: 0, filterCornerHz: BASELINE_FILTER_HZ * CORNER_PER_SETTING });
    const ringsAt = async (hz: number, model: [MirrorRecord, MirrorRecord] | null, composite: boolean) => {
      if (model) for (const eye of eyes) {
        const record = model[eye === "L" ? 0 : 1];
        assertCompensatedWithin(this.center[eye], settings.amplitudeV, hz, [plantOf(record.x), plantOf(record.y)], rig.envelopeV);
      }
      rig.useMirror(model);
      const plan = verifyVisits(settings, hz, this.center, this.settledTiming, rig.nowNs());
      type Lit = { x: number; y: number; sxx: number; syy: number; sxy: number };
      const got = Object.fromEntries(eyes.map(eye => [eye, { rings: [] as Lit[], rests: [] as Lit[] }])) as
        Record<LiveEye, { rings: Lit[]; rests: Lit[] }>;
      await rig.expose(plan, ({ role: { eye, rest }, side, analysis, raster }) => {
        const commanded = commandedReach(side, rig.dPerVolt);
        if (commanded > rig.envelopeV + COMMAND_SLACK_V)
          throw new Error(`${EYE_LABEL[eye]} command reached ${commanded.toFixed(2)} V at ${hz} Hz, beyond the ${rig.envelopeV} V aim limit`);
        const lit = this.ringSpread(eye, raster(), analysis);
        if (lit.spread) got[eye][rest ? "rests" : "rings"].push(lit.spread);
      }, () => eyes.every(eye => got[eye].rings.length >= VERIFY_RINGS && got[eye].rests.length >= VERIFY_RINGS), signal, STEP_LIMIT_MS,
      composite ? (eye, raster) => this.evidence[eye].observeScan(raster.pixels) : undefined);
      return Object.fromEntries(eyes.map(eye => {
        const { rings, rests } = got[eye];
        if (!rings.length || !rests.length) return [eye, null];
        const mid = (values: number[]) => [...values].sort((a, b) => a - b)[values.length >> 1];
        const dot = { sxx: mid(rests.map(r => r.sxx)), syy: mid(rests.map(r => r.syy)), sxy: mid(rests.map(r => r.sxy)) };
        const ring = [...rings].sort((a, b) => a.sxx + a.syy - b.sxx - b.syy)[rings.length >> 1];
        return [eye, { ...ellipseOf({ x: ring.x, y: ring.y, sxx: Math.max(0, ring.sxx - dot.sxx),
          syy: Math.max(0, ring.syy - dot.syy), sxy: ring.sxy - dot.sxy }), hz }];
      })) as Record<LiveEye, VerifyRing | null>;
    };
    const after: Record<LiveEye, VerifyRing[]> = { L: [], R: [] }, previous: Record<LiveEye, VerifyRing[]> = { L: [], R: [] };
    const frequencies: number[] = [];
    let refused = false;
    const zooms = Object.fromEntries(eyes.map(eye => [eye, this.ringZoom(eye, VERIFY_FILL, ZOOM_WIDTH, ZOOM_HEIGHT)])) as
      Record<LiveEye, Zoom | null>;
    try {
      for (const eye of eyes) this.evidence[eye].beginSweep(zooms[eye]);
      const collect = (into: Record<LiveEye, VerifyRing[]>, rings: Record<LiveEye, VerifyRing | null>) => {
        for (const eye of eyes) if (rings[eye]) into[eye].push(rings[eye]!);
      };
      for (const hz of low === null ? [VERIFY_HZ.middle[0]] : [low, VERIFY_HZ.middle[0]]) {
        collect(after, await ringsAt(hz, pair, true));
        frequencies.push(hz);
      }
      refused = true;
      for (const hz of highs) {
        try {
          collect(after, await ringsAt(hz, pair, true));
          frequencies.push(hz);
          refused = false;
          break;
        } catch (error) {
          if (!(error as { refused?: boolean }).refused) throw error;
        }
      }
      for (const eye of eyes) {
        const frame = this.evidence[eye].windowFrame() ?? this.evidence[eye].trailFrame();
        if (frame) s.frame("verify" + eye, frame, { tCapture: Date.now() });
      }
      for (const hz of frequencies) collect(previous, await ringsAt(hz, before, false));
    } finally {
      rig.useMirror(null);
    }
    const picture: VerifyPicture = { eyes: {}, frequencies, before: before ? "stored" : "uncompensated" };
    for (const eye of eyes) {
      const { width, height } = rig.size[eye];
      const view: VerifyView = { width, height, scale: this.scale(eye), after: after[eye], before: previous[eye],
        spreadPct: spreadPct(after[eye]), beforeSpreadPct: spreadPct(previous[eye]),
        verdict: judgeVerify(after[eye], frequencies, refused), zoom: zooms[eye] };
      picture.eyes[eye] = view;
    }
    s.telemetry({ verify: picture });
    return eyes.every(eye => picture.eyes[eye]?.verdict === "ok");
  }
}

