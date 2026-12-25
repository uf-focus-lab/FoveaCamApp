// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// One calibration run: for each placement of the display, show the target, visit
// every platform pose, look at the display with the wide camera and with each
// mirror; then solve the rig. Everything it touches is handed in.
// spec: docs/spec/application/calibrate-rig.md

import type { Point2d } from "core/Geometry";
import type { TargetDetectorResult } from "core/Vision";
import { ConnectorError, connectorError, type SessionConnectors } from "@lib/connector/types";
import { EYES, type Eye } from "@lib/eyes";
import type { PlatformAngles } from "@lib/platform";
import type { RigCapture, RigFrame } from "@lib/rig-model";
import type { RigSolution } from "@lib/rig-solve";
import { PANEL_DELAY_MS, TARGET_CLEAR, TARGET_DESCRIBE, TARGET_SHOW, wideFrameFault, type ShownTarget, type TargetState } from "@lib/target-display";
import { layoutTarget, type TargetLayout } from "@lib/target-pattern";
import type { CommandContext } from "@orchestrator/runtime";
import { findPlatform, type PlatformLink } from "@orchestrator/platform-link";
import { aimAt, ownAngle, panelPose, repeats, type Aim, type EyeSteering, type Panel } from "./aim";
import { createCarrier, RunFault, type Carrier, type Stand } from "./carrier";
import { capturePlan, DEFAULT_PLACEMENTS, leadIn, VISIT_POINTS, type PlacementPlan } from "./capture-plan";
import { MAX_PLACEMENTS, NO_RUN, type RigCoverageMap, type RigFault, type RigReading, type RigRun, type RigRunResult, type Role } from "./contract";
import { averaged, dotsOf, nextExposure, REFRESH_US, RESULTS, rigFrame, shiftBetween, type Exposure, type Look } from "./looks";

/** Results tried for one picture. */
const TRIES = 2 * RESULTS;
/** The rig stands still when the dots move less than this from one frame to the next, px. */
const STILL_PX = 0.05;
const STILL_TIMEOUT_NS = 1_000_000_000n;
/** An eye that looks further than this from its aim may have misread its place. */
const OFF_AIM_CELLS = 3;
/** A display this far from the distance it was drawn for is drawn again. */
const REDRAW = 0.25;
const FAR_MM = 3000, NEAR_MM = 1500;
const LOWEST_LEVEL = 0.1;
const EXPOSURE_TRIES = 6;
const SHOW_LIMITS = { ackMs: 2_000, doneMs: 15_000 };
const HALT_POLL_MS = 100;
const HOME: PlatformAngles = { pan: 0, tilt: 0 };
const NO_ERROR: Point2d = { x: 0, y: 0 };
const ROLES = ["C", "L", "R"] as const;

/** The three cameras and the two mirrors, held for one run. */
export interface CaptureRig {
  baselineMm: number;
  /** Tangents of the undistorted direction of a wide pixel. */
  direction(px: Point2d): Point2d;
  steering: Record<Eye, EyeSteering>;
  gainRange: Record<Role, { min: number; max: number }>;
  /** Host time, on the frames' clock. */
  now(): bigint;
  setLayout(layout: TargetLayout): void;
  /** The first result of a frame exposed wholly after `after`; rejects with `no_frames`. */
  next(camera: Role, after: bigint, signal: AbortSignal): Promise<TargetDetectorResult>;
  expose(camera: Role, exposureUs: number, gainDb: number): Promise<void>;
  /** Asked before every step that moves something: false while the mirror output is off. */
  steerable(): boolean;
  /** Points both mirrors and waits until they stand there; rejects with `halted`, `refused`, `timeout`, `not_ready`. */
  point(volts: Record<Eye, Point2d>, signal: AbortSignal): Promise<void>;
  /** Where the mirrors stood; null when unknown. */
  voltsAt(eye: Eye, ns: bigint): Point2d | null;
  /** Writes the cameras' own settings back. */
  close(): Promise<void>;
}

export interface RigSolver {
  /** Null when the pose has no usable wide view. */
  add(pose: RigFrame[]): Promise<{ reading: RigReading; coverage: RigCoverageMap } | null>;
  solve(): Promise<{ reading: RigReading; solution: RigSolution }>;
  close(): void;
}

export interface EvidenceLog {
  readonly path: string;
  /** Written so far. */
  readonly bytes: number;
  write(line: object): void;
  /** Resolves once everything is written; rejects with what was not. */
  close(): Promise<void>;
}

export interface CaptureSequenceDeps {
  connectors(): SessionConnectors;
  /** Why no run can start, or null. */
  blocked(): RigFault | null;
  open(): Promise<CaptureRig>;
  solver(rig: Pick<RigCapture, "half" | "scale" | "baselineMm" | "platform" | "fullStep">): RigSolver;
  evidence(): Promise<EvidenceLog>;
  publish(run: RigRun): void;
  /** The dots of a picture as x, y, x, y …; none once the camera looks elsewhere. */
  seen?(camera: Role, dots: readonly Point2d[]): void;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}

export interface CaptureOptions {
  placements?: number;
  /** Poses across a placement; for tests. */
  side?: number;
}

/** Voids the picture; shown again once, then it ends the placement. */
class DisplayFault extends ConnectorError {}
// Anything else leaves out one visit or one pose.

const fault = ({ code, message }: RigFault): RigFault => ({ code, message });
const both = <T>(of: (eye: Eye) => T): Record<Eye, T> => ({ L: of("L"), R: of("R") });
const DETECTOR_FAULTS: Record<string, string> = {
  no_target: "The camera does not see the target.",
  wrong_revision: "The camera sees an earlier target.",
  revision_mixed: "The camera saw the display change.",
  too_few_dots: "The camera sees too few dots.",
  identity_conflict: "The dots do not agree with the markers.",
  overexposed: "The dots are too bright.",
  no_corner_marker: "The wide camera sees no corner of the target.",
};
const VOIDS = new Set(["wrong_revision", "revision_mixed"]);
/** Only the wide camera is asked for the revision: a fovea sees one marker or two, and may misread one as a corner. */
const detectorFault = (code: string, camera: Role) => new (camera === "C" && VOIDS.has(code) ? DisplayFault : ConnectorError)(code, DETECTOR_FAULTS[code] ?? code);

export function createCaptureSequence(deps: CaptureSequenceDeps) {
  let state: RigRun = NO_RUN;
  let running: { stop: AbortController; solver: RigSolver | null; done: Promise<unknown> } | null = null;
  let moved: (() => void) | null = null;
  let solution: RigSolution | null = null;

  const report = (patch: Partial<RigRun>) => {
    state = { ...state, ...patch };
    deps.publish(state);
  };
  const count = (error: RigFault) => report({ faults: { ...state.faults, [error.code]: (state.faults[error.code] ?? 0) + 1 }, lastFault: fault(error) });

  /** The platform when there is one; a run without it is a run of single poses. */
  function platformIfAny(): PlatformLink | null {
    try {
      return findPlatform(deps.connectors);
    } catch (error) {
      if (connectorError(error).code === "no_platform") return null;
      throw error;
    }
  }

  function start(options: CaptureOptions = {}, ctx?: CommandContext): Promise<RigRunResult> {
    const { placements } = options;
    if (placements !== undefined && !(Number.isInteger(placements) && placements >= 1 && placements <= MAX_PLACEMENTS))
      throw new ConnectorError("invalid_args", `placements must be a whole number from 1 to ${MAX_PLACEMENTS}.`);
    const block = running ? { code: "busy", message: "A run is in progress." } : deps.blocked();
    if (block) throw new ConnectorError(block.code, block.message);
    const platform = platformIfAny();
    const stop = new AbortController(), here = { stop, solver: null as RigSolver | null, done: Promise.resolve() as Promise<unknown> };
    running = here;
    solution = null;
    report({ ...NO_RUN, phase: "showing", platform: !!platform, placement: { index: 0, of: placements ?? DEFAULT_PLACEMENTS[platform ? "platform" : "alone"] } });
    const signal = ctx?.signal ? AbortSignal.any([ctx.signal, stop.signal]) : stop.signal;
    const work = run(options, platform, signal, here).finally(() => {
      running = null;
      report({ phase: "idle", halted: false, next: null, repeat: false });
    });
    here.done = work.catch(() => {});
    return work;
  }

  async function run(options: CaptureOptions, platform: PlatformLink | null, signal: AbortSignal, here: { solver: RigSolver | null }): Promise<RigRunResult> {
    let rig: CaptureRig | null = null, log: EvidenceLog | null = null, ended: RigFault | null = null, previews: Promise<unknown> = Promise.resolve();
    const captured = { placements: 0, poses: 0, visits: 0 };
    const write = (line: object) => {
      if (!log) return;
      log.write(line);
      report({ evidence: { path: log.path, bytes: log.bytes } });
    };
    try {
      rig = await deps.open();
      log = await deps.evidence();
      const first = platform && await platform.describe(signal).catch(error => { if (signal.aborted) throw error; count(connectorError(error)); return null; });
      const carrier = platform && createCarrier(platform, first, ms => deps.sleep(ms, signal)), fullStep = carrier?.fullStep;
      report({ platformId: carrier?.id ?? null, platformNotes: carrier?.notes ?? [] });
      write({ kind: "run", baselineMm: rig.baselineMm, platform: !!platform, ...(fullStep && { fullStep }), ...(first && { accessory: first }) });
      const plan = capturePlan({ platform: !!platform, limits: platform && await platformStep(platform, () => platform.limits(signal), signal),
        placements: state.placement.of, side: options.side });
      const capture = createPlacement({ rig, platform, carrier, signal, write, captured, take(shown, frames) {
        const { half, scale } = shown;
        if (!here.solver) report({ scale });
        const solver = here.solver ??= deps.solver({ half, scale, baselineMm: rig!.baselineMm, platform: !!platform, fullStep });
        previews = previews.then(() => solver.add(frames)).then(got => got && report({ preview: got.reading, coverage: got.coverage }))
          .catch(error => count(connectorError(error)));
      } });
      for (let first = true, repeat = false; captured.placements < plan.length; first = false) {
        const placement = plan[captured.placements]!;
        if (!first) await operator(placement.before ?? "move_display", repeat, signal);
        report({ placement: { index: captured.placements + 1, of: plan.length }, next: null, repeat: false, lastFault: null });
        repeat = !await capture(placement);
        if (!repeat) captured.placements++;
      }
    } catch (error) {
      ended = signal.aborted ? { code: "stopped", message: "The run was stopped." } : fault(connectorError(error));
      report({ lastFault: ended });
      await platform?.stop();
    } finally {
      await deps.connectors().invoke(TARGET_CLEAR, undefined, { doneMs: 2_000 }).catch(() => {});
      await rig?.close().catch(error => count(connectorError(error)));
    }
    try {
      const { solver } = here;
      if (!solver) throw new ConnectorError(ended?.code ?? "no_dots", ended?.message ?? "Nothing was captured.");
      report({ phase: "solving", halted: false, next: null, repeat: false });
      await previews;
      const started = performance.now(), solved = await solver.solve();
      solution = solved.solution;
      const { faults, slipped, holdout: { sights: _sights, x: _x, ...holdout } } = solution;
      const result: RigRunResult = { ...captured, skipped: state.faults, ended, faults, slipped, holdout, reading: solved.reading, solveMs: Math.round(performance.now() - started) };
      write({ kind: "result", ...result });
      report({ result });
      return result;
    } finally {
      here.solver?.close();
      await log?.close().catch(error => count({ code: "evidence_lost", message: connectorError(error).message }));
      if (log) report({ evidence: { path: log.path, bytes: log.bytes } });
    }
  }

  async function operator(next: NonNullable<RigRun["next"]>, repeat: boolean, signal: AbortSignal): Promise<void> {
    report({ phase: "waiting", next, repeat });
    await new Promise<void>((resolve, reject) => {
      moved = resolve;
      signal.addEventListener("abort", () => reject(connectorError(signal.reason)), { once: true });
      if (signal.aborted) reject(connectorError(signal.reason));
    }).finally(() => { moved = null; });
  }

  /** Any fault of the platform ends the run. */
  async function platformStep<T>(platform: PlatformLink, step: () => Promise<T>, signal: AbortSignal): Promise<T> {
    try {
      return await step();
    } catch (error) {
      if (signal.aborted) throw error;
      const { code, message } = platform.connected ? connectorError(error) : { code: "peer_gone", message: `${platform.name} disconnected.` };
      throw new RunFault(code, message);
    }
  }

  /** Captures placements; false when one ended before its first pose. */
  function createPlacement({ rig, platform, carrier, signal, write, captured, take }: {
    rig: CaptureRig;
    platform: PlatformLink | null;
    carrier: Carrier | null;
    signal: AbortSignal;
    write(line: object): void;
    captured: { placements: number; poses: number; visits: number };
    take(shown: { half: [number, number]; scale: RigCapture["scale"] }, frames: RigFrame[]): void;
  }) {
    let shown!: ShownTarget, layout!: TargetLayout, level = 1, readyAt = 0n, panelSize = "";
    let pose = 0, visit = 0;
    const darkest = (camera: Role): Exposure => ({ refreshes: 2, gainDb: rig.gainRange[camera].min });
    const exposures: Record<Role, Exposure> = { C: darkest("C"), L: darkest("L"), R: darkest("R") };
    /** How far each eye was last found to look beside its calibration; null before its first sighting. */
    const error: Record<Eye, Point2d | null> = { L: null, R: null };
    let volts: Record<Eye, Point2d> = both(() => ({ x: 0, y: 0 }));

    const later = (a: bigint, b: bigint) => (a > b ? a : b);

    // ---- the display ---------------------------------------------------------

    async function show(distanceMm: number): Promise<void> {
      const draw = async (mm: number) => {
        try {
          return await deps.connectors().invoke<ShownTarget>(TARGET_SHOW, { distanceMm: mm, level }, { ...SHOW_LIMITS, signal });
        } catch (error) {
          if (signal.aborted) throw error;
          const { code, message } = connectorError(error);
          throw new DisplayFault(code, message);
        }
      };
      try {
        shown = await draw(distanceMm).catch(error => {
          if (connectorError(error).code === "panel_small" && distanceMm > NEAR_MM) return draw(NEAR_MM);
          throw error;
        });
      } catch (error) {
        if (!signal.aborted) count(connectorError(error));
        throw error;
      }
      layout = layoutTarget(shown.spec);
      const { width, height, pitchMm } = shown.spec, size = `${width}x${height}@${pitchMm}`;
      if ((panelSize ||= size) !== size) throw new RunFault("display_changed", "The display has another size than at the start of the run.");
      rig.setLayout(layout);
      readyAt = rig.now() + BigInt(PANEL_DELAY_MS) * 1_000_000n;
      report({ warnings: shown.warnings, targetDots: layout.dots.length });
      const { columns, rows, cell, dot } = layout;
      write({ kind: "target", spec: shown.spec, columns, rows, cell, dot, level, method: shown.method, warnings: shown.warnings, exposures });
    }

    /** Runs `picture` on the display as it was drawn; a display that changed is drawn again, once. */
    async function onDisplay<T>(picture: () => Promise<T>): Promise<T> {
      for (let again = false; ; again = true) {
        try {
          const taken = await picture();
          await assertShown();
          return taken;
        } catch (error) {
          if (signal.aborted || !(error instanceof DisplayFault)) throw error;
          count(error);
          if (again) throw error;
          await show(shown.spec.distanceMm);
        }
      }
    }

    async function assertShown(): Promise<void> {
      let now: TargetState;
      try {
        now = await deps.connectors().invoke<TargetState>(TARGET_DESCRIBE, undefined, { ...SHOW_LIMITS, signal });
      } catch (error) {
        if (signal.aborted) throw error;
        const { code, message } = connectorError(error);
        throw new DisplayFault(code, message);
      }
      const code = now.fault ?? (now.target?.drawing === shown.drawing ? null : "target_changed");
      if (code) throw new DisplayFault(code, code === "display_covered" ? "The display's own controls cover the target." : "The display no longer shows the target as it was drawn.");
    }

    // ---- pictures ------------------------------------------------------------

    async function look(camera: Role, after = rig.now()): Promise<Look> {
      const results: TargetDetectorResult[] = [];
      let from = later(after, readyAt), last: string | null = null;
      for (let i = 0; i < TRIES && results.length < RESULTS; i++) {
        const result = await rig.next(camera, from, signal);
        from = result.exposureMidpoint;
        const code = result.fault ?? (camera === "C" ? wideFrameFault(shown, result.markers.map(m => m.id)) : null);
        if (code) last = code;
        else results.push(result);
      }
      if (results.length < RESULTS) throw detectorFault(last!, camera);
      const taken = averaged(results, layout);
      if (!taken.dots.size) throw detectorFault("too_few_dots", camera);
      report({ dots: { ...state.dots, [camera]: taken.dots.size } });
      deps.seen?.(camera, [...taken.dots.values()]);
      return taken;
    }

    /** A wide picture of a rig that has come to rest. */
    async function restingLook(): Promise<Look> {
      let before = await rig.next("C", later(rig.now(), readyAt), signal);
      for (const until = rig.now() + STILL_TIMEOUT_NS; ;) {
        const next = await rig.next("C", before.exposureMidpoint, signal), moves = shiftBetween(dotsOf(before), dotsOf(next));
        // Without dots there is nothing to wait for: `look` names the reason.
        if (moves < STILL_PX || moves === Infinity) return look("C", next.exposureMidpoint);
        if (rig.now() > until) throw new ConnectorError("rig_moving", "The rig does not come to rest.");
        before = next;
      }
    }

    function record(camera: Role, taken: Look, role: "wide" | "visit" | "half" | "after", at: { command: RigFrame["command"]; visit: number; volts: [number, number] | null }) {
      write({ kind: "picture", role, camera, placement: captured.placements, pose, ...at, exposure: exposures[camera],
        results: taken.results.map(r => ({ ns: String(r.exposureMidpoint), revision: r.revision, middle: r.middle && [round(r.middle.u, 2), round(r.middle.v, 2)], ids: [...r.dots.ids],
          xy: Array.from(r.dots.xy, v => round(v, 4)), sigma: Array.from(r.dots.sigma, v => round(v, 4)), peak: Array.from(r.dots.peak, v => round(v, 3)) })) });
    }

    // ---- moving --------------------------------------------------------------

    /** Nothing is sent while the output is off; a step it interrupts is done again. */
    async function whileOn<T>(step: () => Promise<T>): Promise<T> {
      for (;;) {
        for (; !rig.steerable(); await deps.sleep(HALT_POLL_MS, signal)) if (!state.halted) report({ halted: true });
        if (state.halted) report({ halted: false });
        try {
          return await step();
        } catch (error) {
          if (signal.aborted || connectorError(error).code !== "halted") throw error;
        }
      }
    }

    async function carry(to: PlatformAngles, how: "moveTo" | "poseAt" = "moveTo") {
      if (!platform || !carrier) return null;
      for (const role of ROLES) deps.seen?.(role, []);
      return await whileOn(() => platformStep(platform, async () => (await carrier[how](to, signal)) ?? null, signal));
    }

    /** Who else drives the platform keeps it until the operator continues; then `move` starts over. */
    async function yielding<T>(move: () => Promise<T>): Promise<T> {
      for (const { phase } = state; ;) {
        try {
          return await move();
        } catch (error) {
          if (signal.aborted || connectorError(error).code !== "superseded") throw error;
          report({ lastFault: { code: "superseded", message: "Someone else drives the platform." } });
          await operator("release_platform", false, signal);
          report({ phase, next: null, lastFault: null });
        }
      }
    }

    /** Carries the rig to a pose from the side every pose is reached from; null when nobody can say where it stands. */
    async function reach(to: PlatformAngles, from: PlatformAngles | undefined): Promise<Stand | null> {
      if (!carrier) return { command: [0, 0], byHand: false, report: null, reached: null };
      let aside = from?.tilt !== to.tilt || from.pan >= to.pan;
      const reached = await yielding(async () => {
        if (aside) await carry(leadIn(to));
        aside = true;
        return await carry(to, "poseAt");
      });
      try {
        return await carrier.stand(to, reached, signal, count);
      } catch (error) {
        skippable(error);
        return null;
      } finally {
        if (carrier.notes.length !== state.platformNotes.length) report({ platformId: carrier.id, platformNotes: carrier.notes });
      }
    }

    async function pointAndLook(to: Record<Eye, Point2d>, eyes: readonly Eye[], pictures: (after: bigint) => Promise<void>): Promise<void> {
      await whileOn(async () => {
        for (const eye of eyes) deps.seen?.(eye, []);
        await rig.point(volts = to, signal);
        await pictures(rig.now());
        if (!rig.steerable()) throw new ConnectorError("halted", "The mirror output was switched off.");
      });
    }

    // ---- exposure ------------------------------------------------------------

    /** Finds the exposure of each camera; false when one is too bright at its shortest. */
    async function fitExposure(cameras: readonly Role[]): Promise<boolean> {
      const fits = await Promise.all(cameras.map(async camera => {
        await applyExposure(camera);
        for (let i = 0; i < EXPOSURE_TRIES; i++) {
          const result = await rig.next(camera, later(rig.now(), readyAt), signal), next = nextExposure(exposures[camera], result, rig.gainRange[camera]);
          if (next === "keep") {
            // As bright as it goes and still nothing: the target is elsewhere.
            if (!result.dots.ids.length) { exposures[camera] = darkest(camera); await applyExposure(camera); }
            return true;
          }
          if (next === "too_bright") return false;
          exposures[camera] = next;
          await applyExposure(camera);
        }
        return true;
      }));
      report({ exposureUs: { ...state.exposureUs, ...Object.fromEntries(cameras.map(c => [c, Math.round(exposures[c].refreshes * REFRESH_US)])) } });
      return fits.every(Boolean);
    }

    const applyExposure = (camera: Role, part = 1) => rig.expose(camera, exposures[camera].refreshes * part * REFRESH_US, exposures[camera].gainDb);

    /** The bloom: how far the dots move at half the exposure. Nothing else moves. */
    async function halfExposure(full: Partial<Record<Role, Look>>, at: Parameters<typeof record>[3]): Promise<void> {
      const cameras = ROLES.filter(c => full[c]), bloomPx = { ...state.bloomPx };
      try {
        await Promise.all(cameras.map(c => applyExposure(c, 0.5)));
        for (const camera of cameras) {
          const half = await look(camera);
          bloomPx[camera] = Math.max(bloomPx[camera] ?? 0, round(shiftBetween(full[camera]!.dots, half.dots), 4));
          record(camera, half, "half", at);
        }
        if (rig.steerable()) report({ bloomPx });
      } finally {
        await Promise.all(cameras.map(c => applyExposure(c)));
      }
    }

    // ---- a pose --------------------------------------------------------------

    const panelOf = (wide: Look): Panel => {
      const { dots } = rigFrame(wide, layout, { camera: "C", placement: 0, pose: 0, visit: -1, command: [0, 0], volts: null });
      for (let i = 0; i < dots.length; i += 4) {
        const { x, y } = rig.direction({ x: dots[i + 2]!, y: dots[i + 3]! });
        dots[i + 2] = x;
        dots[i + 3] = y;
      }
      return panelPose(dots);
    };
    const halfPanel = (): [number, number] => [(shown.spec.width * shown.spec.pitchMm) / 2, (shown.spec.height * shown.spec.pitchMm) / 2];

    function aimsOf(panel: Panel): Record<Eye, (Aim | null)[]> {
      const half = halfPanel(), aims: Record<Eye, (Aim | null)[]> = { L: [], R: [] };
      for (const eye of EYES) for (const [u, v] of VISIT_POINTS) {
        const aim = aimAt(panel, eye, rig.baselineMm, half, { x: u * half[0], y: v * half[1] }, error[eye] ?? NO_ERROR, rig.steering[eye]);
        aims[eye].push(aim && !repeats(aim, aims[eye]) ? aim : null);
      }
      return aims;
    }

    /** Where the eye looked against its aim. One misread marker names another place, so an eye not yet seen needs two. */
    function sighted(eye: Eye, taken: Look, aim: Aim, panel: Panel, stood: Point2d): void {
      const { middle } = taken, cell = layout.cell * layout.pitchMm;
      const near = middle && Math.hypot(middle.x - aim.at.x, middle.y - aim.at.y) <= OFF_AIM_CELLS * cell;
      if (!middle || (!near && (error[eye] || taken.markers < 2))) throw new ConnectorError("off_aim", `The ${eye} eye looks beside its aim.`);
      const own = ownAngle(panel, eye, rig.baselineMm, middle), said = rig.steering[eye].toAngle(stood);
      error[eye] = { x: own.x - said.x, y: own.y - said.y };
    }

    async function capturePose(asked: PlatformAngles, { command, byHand, report: accessory, reached }: Stand, bloom: boolean): Promise<boolean> {
      const own = { command, visit: -1, volts: null };
      const frames: RigFrame[] = [];
      const add = (camera: Role, taken: Look, at: { visit: number; volts: [number, number] | null }) => {
        frames.push(rigFrame(taken, layout, { camera, placement: captured.placements, pose, command, ...(byHand && { byHand }), ...at }));
        record(camera, taken, camera === "C" ? "wide" : "visit", { command, ...at });
      };
      let used: RigFault | null = null;
      try {
        const wide = await onDisplay(restingLook);
        add("C", wide, own);
        const panel = panelOf(wide);
        for (const i of VISIT_POINTS.keys()) {
          // Asked anew each time: the last sighting tells where the eye really looks.
          const aims = both(eye => aimsOf(panel)[eye][i]!), eyes = EYES.filter(eye => aims[eye]);
          report({ visit: { index: i + 1, of: VISIT_POINTS.length } });
          if (!eyes.length) continue;
          const seen = await onDisplay(() => visitOnce(aims, eyes, panel));
          const kept: Partial<Record<Role, Look>> = { C: wide };
          for (const eye of eyes) {
            const got = seen[eye];
            if (!got) continue;
            kept[eye] = got.taken;
            add(eye, got.taken, { visit: visit++, volts: [got.stood.x, got.stood.y] });
            captured.visits++;
          }
          if (i === 0 && bloom) await onDisplay(() => halfExposure(kept, own)).catch(skippable);
        }
        const after = await onDisplay(() => look("C"));
        record("C", after, "after", own);
        const moves = shiftBetween(wide.dots, after.dots);
        if (moves > STILL_PX) {
          frames.length = 0;
          throw new ConnectorError("rig_moving", `The rig moved by ${moves.toFixed(2)} px during the pose.`);
        }
      } catch (error) {
        used = fault(connectorError(error));
        skippable(error);
      } finally {
        // A pose cut short keeps what it has.
        const complete = frames.length > 1;
        write({ kind: "pose", pose, used: complete, fault: used, asked, platform: accessory, ...(reached && { reached }), ...(byHand && { byHand }) });
        if (complete) {
          take({ half: halfPanel(), scale: shown.spec.scale }, frames);
          captured.poses++;
        }
        pose++;
      }
      return frames.length > 1;
    }

    /** Counts what leaves out one picture; throws what ends more than that. */
    function skippable(error: unknown): void {
      if (signal.aborted || error instanceof DisplayFault || error instanceof RunFault) throw error;
      const named = connectorError(error);
      if (named.code === "not_ready") throw new RunFault(named.code, named.message);
      count(named);
    }

    /** One look of each eye; an eye that fails alone is left out alone. */
    async function visitOnce(aims: Record<Eye, Aim | null>, eyes: readonly Eye[], panel: Panel) {
      let seen: Partial<Record<Eye, { taken: Look; stood: Point2d }>> = {}, missed: unknown[] = [];
      const before = { ...error };
      try {
        await pointAndLook(both(eye => aims[eye]?.volts ?? volts[eye]), eyes, async after => {
          seen = {};
          missed = [];
          await Promise.all(eyes.map(async eye => {
            try {
              const taken = await look(eye, after), stood = taken.results.map(r => rig.voltsAt(eye, r.exposureMidpoint));
              if (stood.some(v => !v)) throw new ConnectorError("no_pose", "The mirror's voltage at the exposure is unknown.");
              const mean = (axis: "x" | "y") => stood.reduce((sum, v) => sum + v![axis], 0) / stood.length;
              const at = { x: mean("x"), y: mean("y") };
              sighted(eye, taken, aims[eye]!, panel, at);
              seen[eye] = { taken, stood: at };
            } catch (error) {
              missed.push(error);
            }
          }));
          const voided = missed.find(e => signal.aborted || e instanceof DisplayFault);
          if (voided) throw voided;
        });
      } catch (failure) {
        Object.assign(error, before);
        if (signal.aborted || failure instanceof DisplayFault) throw failure;
        skippable(failure);
      }
      missed.forEach(skippable);
      return seen;
    }

    // ---- a placement -----------------------------------------------------------

    /** Draws the target for where the display stands, and finds the exposures. */
    async function prepare(): Promise<void> {
      report({ phase: "showing" });
      await yielding(() => carry(HOME));
      // The larger dots of a far target are seen from everywhere.
      await show(FAR_MM);
      for (let drawn = false; ;) {
        let fits = await fitExposure(["C"]);
        if (fits) {
          const panel = panelOf(await onDisplay(restingLook)), away = Math.hypot(...panel.t);
          if (!drawn && Math.abs(Math.log(away / shown.spec.distanceMm)) > REDRAW) {
            drawn = true;
            await show(away);
            continue;
          }
          const aims = both(eye => aimsOf(panel)[eye][0]!), eyes = EYES.filter(eye => aims[eye]);
          await pointAndLook(both(eye => aims[eye]?.volts ?? volts[eye]), eyes, async () => { fits = await fitExposure(eyes); });
        }
        if (fits) return;
        if (level / 2 < LOWEST_LEVEL) throw detectorFault("overexposed", "C");
        level /= 2;
        await show(shown.spec.distanceMm);
      }
    }

    return async (plan: PlacementPlan): Promise<boolean> => {
      const before = captured.poses;
      report({ pose: { index: 0, of: plan.poses.length }, visit: { index: 0, of: VISIT_POINTS.length } });
      write({ kind: "placement", placement: captured.placements, ...plan });
      try {
        await prepare();
        report({ phase: "capturing" });
        for (const [i, at] of plan.poses.entries()) {
          report({ pose: { index: i + 1, of: plan.poses.length } });
          const stand = await reach(at, plan.poses[i - 1]);
          if (stand) await capturePose(at, stand, plan.bloom.includes(i));
        }
        // Level again, so that the operator sees where the rig looks.
        await yielding(() => carry(HOME));
      } catch (error) {
        if (signal.aborted || error instanceof RunFault) throw error;
        const named = connectorError(error);
        if (named.code === "not_ready") throw error;
        if (!(error instanceof DisplayFault)) count(named);
      }
      return captured.poses > before;
    };
  }

  return {
    get active() {
      return running !== null;
    },
    get state() {
      return state;
    },
    /** The last solve in full. */
    get solution() {
      return solution;
    },
    start,
    /** Ends the capture, then solves what it has unless told not to or solving already. Waits for the end. */
    async stop(reason = "The run was stopped.", solve = true): Promise<void> {
      const here = running;
      if (!here) return;
      if (!solve || state.phase === "solving") here.solver?.close();
      here.stop.abort(new ConnectorError("stopped", reason));
      await here.done;
    },
    nextPlacement(): void {
      if (!moved) throw new ConnectorError("not_ready", "The run does not wait for the display.");
      moved();
    },
    reset(): void {
      state = NO_RUN;
      solution = null;
    },
  };
}

function round(v: number, digits: number): number {
  const k = 10 ** digits;
  return Math.round(v * k) / k;
}
