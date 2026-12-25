// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The markerless drift measurement: both eyes visit a grid of directions, the
// match nodes place each fovea in the wide view, and one drift is solved for
// all poses. Nothing is written here.
// spec: docs/spec/application/calibration.md#self-calibration

import type { Point2d } from "core/Geometry";
import { ConnectorError, connectorError } from "@lib/connector/types";
import type { CommandContext } from "@orchestrator/runtime";
import { appliedParameters, driftFault, driftFrom, MAGNIFICATION_SIGMA, magnificationFrom, solveDrift, type DriftSolution, type MatchSample } from "@lib/drift-solve";
import { EYES, type Eye } from "@lib/eyes";
import type { SampleStats } from "@lib/orchestrator/stats";
import type { EyeDrifts } from "@lib/pointing-drift";
import { pointingErrorMap } from "@lib/pointing-error-map";
import type { TileMatchAnswer, TileMatchRequest } from "@lib/tile-match";
import type { SequencePoint } from "@modules/calibrate-extrinsic/contract";
import { NO_SELF_CALIBRATION, type MagnificationEstimate, type SelfCalibration, type SelfCalibrationResult } from "./contract";
import {
  aimAt, arrowsOf, boxOf, clipRange, GRID_RANGE, GRID_SIDE, inverseDepthOf, located, lookWindow, MAX_GRID_SIDE,
  planLooks, rangeSigma, samplesOf, TILE_NOISE, type MatchView,
} from "./self-calibrate-plan";

/** Tile frames whose median makes one pose. */
const FRAMES = 5;
/** Frames that may have been exposed before a pose was reached. */
const SKIP = 2;
/** Both eyes on the gaze to this, tangent: closer is not worth a second move. */
const CENTRED = 4e-3;
/** Three-camera features a pose needs to count. */
const MIN_PAIRS = 3;
/** Poses after which a fovea's still light is told from the scene. */
const STILL_AFTER = 8;
/** A pose lost to one of these may be found once the still light is known. */
const RETRIED = ["no_match", "few_features"];

export type MatchAsk = Pick<TileMatchRequest, "homography" | "look">;

/** The rig as one run uses it, from `open` to `close`. */
export interface SelfCalibrationRig {
  view: MatchView;
  baselineMm: number;
  /** The drift in force; the search and the aim start from it. */
  saved: EyeDrifts;
  /** The stored magnifications; `view.zoom` is what the matches assume. */
  magnification: Record<Eye, number | null>;
  /** The eye's volts for this raw own angle are inside its range. */
  reaches(eye: Eye, raw: Point2d): boolean;
  /** Moves both eyes and resolves once both rest there, with the raw angles they stand at. */
  move(raw: Record<Eye, Point2d>, signal: AbortSignal): Promise<Record<Eye, Point2d>>;
  match(asks: Record<Eye, MatchAsk>, options: Pick<TileMatchRequest, "tiles" | "frames" | "skip" | "still">, signal: AbortSignal): Promise<Record<Eye, TileMatchAnswer[]>>;
  /** The match workers' own time per answered frame so far, ms. */
  matchMs(): Record<Eye, SampleStats | null>;
  /** Why no pose can be reached any more, or null: it ends the run instead of one pose. */
  ended(): ConnectorError | null;
  close(): void;
}

export interface SelfCalibrateDeps {
  /** Why a run cannot start now, or null. */
  blocked(): { code: string; message: string } | null;
  open(): Promise<SelfCalibrationRig>;
  publish(state: SelfCalibration): void;
}

export interface SelfCalibrateOptions {
  cols?: number;
  rows?: number;
  rangeX?: number;
  rangeY?: number;
  knownRange?: number;
}

function checked({ cols = GRID_SIDE, rows = GRID_SIDE, rangeX = GRID_RANGE.x, rangeY = GRID_RANGE.y, knownRange }: SelfCalibrateOptions) {
  if (![cols, rows].every(n => Number.isInteger(n) && n >= 2 && n <= MAX_GRID_SIDE))
    throw new ConnectorError("invalid_args", `cols and rows must be whole numbers from 2 to ${MAX_GRID_SIDE}.`);
  if (!(rangeX > 0 && rangeX <= 0.3 && rangeY > 0 && rangeY <= 0.3))
    throw new ConnectorError("invalid_args", "rangeX and rangeY must be above 0 and at most 0.3 radians.");
  if (knownRange !== undefined && !(knownRange >= 1 && knownRange <= 1000))
    throw new ConnectorError("invalid_args", "knownRange must be from 1 to 1000 metres.");
  return { cols, rows, range: { x: rangeX, y: rangeY }, knownRange: knownRange ?? null };
}

export function createSelfCalibration(deps: SelfCalibrateDeps) {
  let state: SelfCalibration = NO_SELF_CALIBRATION;
  let running: { stop: AbortController; done: Promise<unknown> } | null = null;
  let solution: DriftSolution | null = null;
  let assumed: Record<Eye, number> | null = null;
  let stored: Record<Eye, number | null> = { L: null, R: null };

  const publish = (patch: Partial<SelfCalibration>) => deps.publish((state = { ...state, ...patch }));

  function magnification(): Record<Eye, MagnificationEstimate> | null {
    if (!solution || !assumed) return null;
    const applied = magnificationFrom(solution, assumed), seen = solution.magnification, zoom = assumed;
    const of = (eye: Eye): MagnificationEstimate => ({
      stored: stored[eye], value: zoom[eye] * seen[eye].value, sigma: seen[eye].sigma,
      pinned: seen[eye].sigma <= MAGNIFICATION_SIGMA, applies: applied[eye] !== null,
    });
    return { L: of("L"), R: of("R") };
  }

  /** Look, and look again from where the scene really is, until both eyes share a view. */
  async function visit(rig: SelfCalibrationRig, pose: number, gaze: Point2d, inverseDepth: number, still: boolean, found: Record<Eye, Set<number>>, signal: AbortSignal) {
    const { view, baselineMm, saved } = rig;
    const go = async (inverse: number) => {
      // The range fits parallel eyes; converging on a near scene, the outer one may need the gaze pulled in.
      const at = clipRange(gaze, g => {
        const raw = aimAt(g, inverse, baselineMm, saved);
        return EYES.every(eye => rig.reaches(eye, raw[eye]));
      });
      return rig.move(aimAt(at, inverse, baselineMm, saved), signal);
    };
    const ask = (raw: Record<Eye, Point2d>, inverse: number | null) => {
      const of = (eye: Eye): MatchAsk =>
        ({ homography: view.homography(eye, raw[eye]), look: lookWindow(eye, raw[eye], inverse, baselineMm, saved, view) });
      return { L: of("L"), R: of("R") };
    };
    const missing = (answers: Record<Eye, TileMatchAnswer[]>) => {
      const lost = EYES.filter(eye => !answers[eye].some(located));
      for (const eye of EYES) found[eye][lost.includes(eye) ? "delete" : "add"](pose);
      return lost.length ? new ConnectorError("no_match", `The ${lost.join(" and ")} fovea was not found in the wide view.`) : null;
    };

    let raw = await go(inverseDepth);
    const coarse = await rig.match(ask(raw, null), { tiles: false, frames: 1, skip: SKIP, still }, signal);
    const fault = missing(coarse);
    if (fault) throw fault;
    const at = { L: coarse.L.find(located)!.frame!.at, R: coarse.R.find(located)!.frame!.at };
    const inverse = inverseDepthOf(at, raw, baselineMm, saved, view);
    if (EYES.some(eye => Math.abs(view.toDirection(at[eye]).x - Math.tan(gaze.x)) > CENTRED)) raw = await go(inverse);

    const fine = await rig.match(ask(raw, inverse), { tiles: true, frames: FRAMES, skip: SKIP, still }, signal);
    const lost = missing(fine);
    if (lost) throw lost;
    const answers = { L: fine.L.filter(located), R: fine.R.filter(located) };
    const samples = samplesOf(pose, answers, raw, view, state.knownRange && state.knownRange * 1000);
    const left = new Set(samples.filter(s => s.eye === "L").map(s => s.feature));
    const pairs = samples.filter(s => s.eye === "R" && left.has(s.feature)).length;
    if (pairs < MIN_PAIRS) throw new ConnectorError("few_features", `Only ${pairs} features were seen by all three cameras.`);
    return { samples, inverse };
  }

  function run(options: SelfCalibrateOptions, ctx?: CommandContext): Promise<SelfCalibrationResult> {
    const { cols, rows, range, knownRange } = checked(options);
    const block = running ? { code: "busy", message: "A self-calibration is running." } : deps.blocked();
    if (block) throw new ConnectorError(block.code, block.message);
    const stop = new AbortController();
    const signal = ctx?.signal ? AbortSignal.any([ctx.signal, stop.signal]) : stop.signal;
    const report = (patch: Partial<SelfCalibration>) => {
      publish(patch);
      const { phase, index, total, samples, poses, lastFault } = state;
      ctx?.progress?.({ phase, index, total, samples, poses, lastFault });
    };

    const work = (async (): Promise<SelfCalibrationResult> => {
      solution = null;
      report({ ...NO_SELF_CALIBRATION, phase: "running", knownRange });
      let rig: SelfCalibrationRig | null = null;
      const skipped = new Set<number>(), visited = new Set<number>();
      const found: Record<Eye, Set<number>> = { L: new Set(), R: new Set() };
      let sampled = 0;
      try {
        const held = rig = await deps.open();
        const { view, baselineMm, saved, reaches } = held;
        assumed = view.zoom;
        stored = held.magnification;
        const clipped = clipRange(range, gaze => {
          const raw = aimAt(gaze, 0, baselineMm, saved);
          return EYES.every(eye => reaches(eye, raw[eye]));
        });
        const { looks, points } = planLooks(clipped, cols, rows, knownRange !== null);
        const grid: SequencePoint[] = points.map(at => ({ ...at, state: "pending" }));
        report({ index: 1, total: looks.length, box: boxOf(clipped), grid: { cols, rows, points: grid } });

        const samples: MatchSample[] = [];
        let inverseDepth = knownRange ? 1 / (knownRange * 1000) : 0;
        const take = async (i: number, still: boolean) => {
          const { gaze, point } = looks[i]!;
          signal.throwIfAborted();
          report({ index: i + 1 });
          visited.add(i);
          let fault: { code: string; message: string } | undefined;
          try {
            const seen = await visit(held, i, gaze, inverseDepth, still, found, signal);
            samples.push(...seen.samples);
            inverseDepth = seen.inverse;
            sampled++;
            skipped.delete(i);
            solution = solveDrift(samples, { baselineMm, noise: TILE_NOISE, field: clipped, rangeSigma: knownRange ? rangeSigma(knownRange * 1000) : 0 });
          } catch (error) {
            const end = signal.aborted ? connectorError(signal.reason) : held.ended();
            if (end) throw end;
            const { code, message } = connectorError(error);
            fault = { code, message };
            skipped.add(i);
          }
          if (point !== null) grid[point] = { ...points[point]!, state: fault ? "skipped" : "sampled", ...(fault && { fault }) };
          report({
            grid: { cols, rows, points: [...grid] },
            samples: samples.length, poses: sampled,
            visited: visited.size, found: { L: found.L.size, R: found.R.size }, coverage: solution?.coverage ?? null,
            estimate: solution?.parameters ?? null,
            applies: solution ? appliedParameters(solution) : [],
            magnification: magnification(),
            inlierRatio: solution?.inlierRatio ?? null,
            residuals: solution ? arrowsOf(solution.residuals, view) : [],
            errorMap: solution && pointingErrorMap(solution.pointing, clipped),
            matchMs: held.matchMs(),
            applyFault: driftFault(solution, saved),
            ...(fault && { lastFault: fault }),
          });
          return fault?.code;
        };
        const again: number[] = [];
        for (const i of looks.keys()) if (RETRIED.includes(await take(i, i >= STILL_AFTER) ?? "")) again.push(i);
        if (looks.length > STILL_AFTER) for (const i of again) await take(i, true);
        return { sampled, skipped: skipped.size, estimate: state.estimate, fault: state.applyFault };
      } catch (error) {
        const { code, message } = connectorError(error);
        report({ lastFault: { code, message } });
        throw error;
      } finally {
        rig?.close();
        running = null;
        report({ phase: "idle" });
      }
    })();
    running = { stop, done: work.catch(() => {}) };
    return work;
  }

  /** Ends the run and waits for it; the samples and their estimate stay. */
  async function stop(reason = "The self-calibration was stopped."): Promise<void> {
    running?.stop.abort(new ConnectorError("stopped", reason));
    await running?.done;
  }

  return {
    get active() {
      return running !== null;
    },
    get state() {
      return state;
    },
    run,
    stop,
    /** The drift to store in place of `saved`; throws the named fault that forbids it. */
    result(saved: EyeDrifts): EyeDrifts {
      if (running) throw new ConnectorError("busy", "A self-calibration is running.");
      const fault = driftFault(solution, saved);
      if (fault) {
        publish({ applyFault: fault });
        throw new ConnectorError(fault.code, fault.message);
      }
      return driftFrom(solution!, saved);
    },
    /** Each eye's magnification to store beside the drift, as the strip shows it; null keeps the stored one. */
    get magnification(): Record<Eye, number | null> {
      const of = (eye: Eye) => { const m = state.magnification?.[eye]; return m?.applies ? m.value : null; };
      return { L: of("L"), R: of("R") };
    },
    /** The saved drift changed: judge the estimate against it again. */
    savedChanged(saved: EyeDrifts, applied: boolean): void {
      if (!solution) return;
      const now = this.magnification;
      if (applied) stored = { L: now.L ?? stored.L, R: now.R ?? stored.R };
      publish({ applyFault: driftFault(solution, saved), magnification: magnification(), applied });
    },
    reset(): void {
      solution = null;
      state = NO_SELF_CALIBRATION;
    },
  };
}
