// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// One owner, by hand or automatic, runs the loop until it stops or its deadline passes.
// Disparity Scope's nodes (spec disparity-scope §topology, §match-join, §control-law) with
// this app's targeting: the `vergence` node steers both eyes through their tracks while the
// mirrors idle, and stands while it is held. Session-local intent: the nodes exist only
// while engaged. spec: docs/spec/application/mirror-link.md#auto-vergence

import type { Size } from "core/Geometry";
import type { VergenceResult } from "core/Tracker";
import type { Eye } from "@lib/eyes";
import { statusView, type MotionStatus, type StatusView } from "@lib/motion-status";
import { distanceToVerge } from "@lib/stereo";
import { deg } from "@lib/util/math";
import { createMatchGeometry } from "@lib/vergence/match-loop";
import { SHIFT_LIMIT_DEG, VERGE_MIN_DISTANCE_MM, VSHIFT_LIMIT_DEG } from "@lib/vergence/tuning";
import { seedVergence, type VergenceSeed } from "@lib/vergence/vergence";
import type { CalibratedTriple } from "@orchestrator/calibration";
import { radians } from "@orchestrator/fovea-pipeline";
import type { ServerSession } from "@orchestrator/runtime";
import type { mirrorLink, VergencePlace } from "./contract";
import { flownVergence } from "./eye-run";
import type { LinkGraph, VergenceParams } from "./graph";
import { DOF_EPS, type Pose } from "./pose";
import { VergenceDeadline } from "./vergence-deadline";
import { clampAutoVergenceTimeout } from "./vergence-timeout";

/** Physical saturation limits for the vergence DOF, in radians. */
const SHIFT_LIMIT = radians(SHIFT_LIMIT_DEG);
const VSHIFT_LIMIT = radians(VSHIFT_LIMIT_DEG);
/** `seedVergence`'s parallel-ray guard (spec §seed-space). */
const SEED_PARALLEL_EPS = 1e-9;
const NOT_FOLLOWING = "hold: mirrors not following";
const DOF_SHOWN_INTERVAL_MS = 100;

type Declared = NonNullable<LinkGraph["vergence"]>;

export interface VergenceRunDeps {
  s: Pick<ServerSession<typeof mirrorLink>, "state" | "setState" | "telemetry">;
  pose: Pose;
  optics(): Pick<CalibratedTriple, "undistort" | "magnification" | "zoomOverride" | "conv"> | null;
  /** The loop's nodes: `declare` builds or retires them, the rest speaks to them while they run. */
  nodes: {
    declare(): void;
    tell(params: VergenceParams): void;
    strip(rect: Declared["strip"]): void;
    scales(scales: Declared["scales"]): void;
    tap(read: (r: VergenceResult) => void): () => void;
  };
  /** The eyes' planner tracks: fed by the loop, or gone. */
  tracks: { link(): void; drop(): void };
  /** The eyes fly something the loop cannot match on: it stands. */
  hold(): boolean;
  /** An automatic run gives way to what is asked for next. */
  yields(): boolean;
  halted(): boolean;
  /** The session's one queue. */
  queue(op: () => Promise<void>): void;
  /** The pose moved: draw it and aim there. */
  moved(): void;
}

export function createVergenceRun({ s, pose, optics, nodes, tracks, hold, yields, halted, queue, moved }: VergenceRunDeps) {
  const now = () => performance.now();
  let engaged = false;
  /** The nodes are declared. */
  let looping = false;
  let node: { dispose(): void } | null = null;
  let status = "off";
  let owner: "manual" | "automatic" | null = null;
  const deadline = new VergenceDeadline(
    () => clampAutoVergenceTimeout(s.state.auto_vergence_timeout_s) * 1000,
    (due) => {
      // Freeze control immediately even if a camera operation holds the queue.
      // Normal stop then flushes the held pose and retires the nodes.
      sync();
      queue(async () => {
        if (due()) stopAutomatic();
      });
    },
  );

  /** Wide/fovea source dims — the loop's crop space + needle base
   *  (spec disparity-scope §needle-geometry). */
  let wide: Size = { width: 0, height: 0 };
  let fovea: Size = { width: 0, height: 0 };
  let dofShownAt = -Infinity;
  /** A Verge/Shift slider is under the pointer: what the loop finds is not shown meanwhile. */
  let dofHeld = false;
  /** What that pointer set, given to the loop again when it lets go. */
  let dragged: Partial<VergenceSeed> = {};

  const matching = createMatchGeometry({
    geometry: () => ({ wide, fovea, magnification: optics()?.magnification ?? null,
      zoomOverride: optics()?.zoomOverride ?? null, knob: 0 }),
    tuning: () => s.state.tuning,
  });

  /** The last write, which the node takes once per `n`. */
  let write: NonNullable<VergenceParams["set"]> = { n: 0 };
  let sentParams = "";
  /** When a pair last found the mirrors elsewhere. */
  let notFollowingAt = -Infinity;

  const superseded = () => owner === "automatic" && (deadline.expired || yields());

  function params(): VergenceParams {
    const { undistort } = optics()!, { pan, depth, v_shift, min_score } = s.state.tuning;
    const { eyeTrim } = pose;
    return {
      scale: matching.stripScale,
      lens: { focal: { ...undistort!.focal }, center: { ...undistort!.center } },
      baselineMm: s.state.baseline,
      share: { pan, verge: depth, v_shift },
      limits: { pan: SHIFT_LIMIT, verge: distanceToVerge(VERGE_MIN_DISTANCE_MM, s.state.baseline), v_shift: VSHIFT_LIMIT },
      minScore: min_score,
      hold: hold() || superseded(),
      set: write,
      turn: { L: { ...eyeTrim.L }, R: { ...eyeTrim.R } },
    };
  }

  /** Tells the node what changed. */
  function sync(): void {
    if (!looping || !optics()) return;
    const next = params(), text = JSON.stringify(next);
    if (text === sentParams) return;
    sentParams = text;
    nodes.tell(next);
  }

  /** The loop as the graph declares it, null while it is off. */
  function declared(): Declared | null {
    if (!looping) return null;
    const { pan, verge, v_shift } = pose.dof;
    return {
      strip: matching.stripRect(pose.target), scales: matching.scales(),
      params: { ...params(), set: { n: write.n, point: pose.target, dof: { panX: pan.x, panY: pan.y, verge, v_shift } } },
    };
  }

  /** Puts the node on the current target and what `change` names at once. */
  function writeDof({ pan, ...change }: Partial<VergenceSeed>): void {
    pose.dof = { ...pose.dof, ...(pan && { pan }), ...change };
    write = { n: write.n + 1, point: pose.target, dof: { ...(pan && { panX: pan.x, panY: pan.y }), ...change } };
    sync();
  }

  const reached = () => ({ verge: pose.dof.verge, shift: deg(pose.dof.v_shift) });
  const flown = () => flownVergence({ engaged, set: { verge: s.state.verge, shift: s.state.shift }, reached: reached() });

  /** The verge and shift of the pose the eyes stand at: at an edge, not `flown`'s. The trims are each eye's own. */
  function standing(): { verge: number; shift: number } {
    if (!pose.isShort()) return flown();
    const { l, r } = pose.standingAngles(), { L, R } = pose.eyeTrim;
    const { verge, v_shift } = seedVergence({ x: l.x - L.x, y: l.y - L.y }, { x: r.x - R.x, y: r.y - R.y },
      pose.targetAngle, s.state.baseline, SEED_PARALLEL_EPS);
    return { verge, shift: deg(v_shift) };
  }

  function showDof(): void {
    dofShownAt = now();
    s.telemetry({ vergence_dof: reached() });
  }

  function publishStatus(): void {
    s.telemetry({ vergence_status: status });
  }

  /** Once a pointer lets go of the sliders the loop goes on from where it put them. */
  function holdDof(held: boolean): void {
    dofHeld = held;
    if (!held && engaged) {
      if (Object.keys(dragged).length) writeDof(dragged);
      showDof();
    }
    dragged = {};
  }

  /** A Verge or Shift from a caller moves the running loop. Answers whether it is a move,
   *  not the loop's own value coming back. */
  function set(change: Partial<Pick<VergenceSeed, "verge" | "v_shift">>): boolean {
    if (!engaged) return true;
    const moves = (["verge", "v_shift"] as const).some(key => Math.abs((change[key] ?? pose.dof[key]) - pose.dof[key]) > DOF_EPS);
    if (dofHeld) dragged = { ...dragged, ...change };
    writeDof(change);
    showDof();
    return moves;
  }

  function steerStrip(): void {
    if (looping && optics()) nodes.strip(matching.stripRect(pose.target));
  }

  /** The target moved. A steer re-references the loop: the new ray is the new intent. */
  function retarget(): void {
    if (engaged) writeDof({ pan: { x: 0, y: 0 } });
    steerStrip();
  }

  function retune(): void {
    if (looping && optics()) nodes.scales(matching.scales());
    sync();
    steerStrip();
  }

  /** Holds the loop on the pose it has now, and shows that one: a scan start records it. */
  function stay(): void {
    if (!engaged) return;
    writeDof(pose.dof);
    if (!dofHeld) showDof();
  }

  let shownRepeating = false, shownPairs = 0;
  function onResult(r: VergenceResult): void {
    if (!engaged || superseded()) return;
    if (r.verdict === "not following") notFollowingAt = now();
    const held = hold();
    status = held ? "paused: scanning"
      : halted() || now() - notFollowingAt < DOF_SHOWN_INTERVAL_MS ? NOT_FOLLOWING
      : r.verdict === "stale" ? "hold: match stale"
      : r.verdict === "low score" ? "hold: match low score"
      : r.verdict === "ambiguous" ? "hold: match ambiguous"
      : (r.verdict === "stepped" || r.verdict === "confirming") && !r.settled ? "hunting"
      : "tracking";
    // Shown before the last write, the pose is not the node's any more.
    if (r.set === write.n && !held) {
      pose.dof = { pan: { x: r.dof.panX, y: r.dof.panY }, verge: r.dof.verge, v_shift: r.dof.v_shift };
      if (!dofHeld && now() - dofShownAt >= DOF_SHOWN_INTERVAL_MS) {
        showDof();
        moved();
      }
    }
    if (r.pairs !== shownPairs) {
      shownPairs = r.pairs;
      const chosen = (eye: Eye): VergencePlace | null => {
        const { place } = r.eyes[eye];
        return place && { x: r.target.x + place.x, y: r.target.y + place.y, score: r.scores[eye] };
      };
      s.telemetry({ vergence_places: { L: chosen("L"), R: chosen("R") } });
    }
    if (r.repeating !== shownRepeating) s.telemetry({ vergence_repeating: shownRepeating = r.repeating });
    publishStatus();
  }

  /** The loop starts from the CURRENT commanded pose — ANGLES, never a
   *  volts round-trip (spec disparity-scope §seed-space). */
  function seedFromPose(): void {
    // The manual eye trims are in every eye's angles; do not seed them twice.
    const A = pose.anglesAt({ x: 0, y: 0 }, false);
    writeDof(seedVergence(A.l, A.r, pose.targetAngle, s.state.baseline, SEED_PARALLEL_EPS));
  }

  /** Local mirror of the published refusal — the runtime hands no telemetry
   *  back, and the `startVergence` command reports the reason it just set. */
  let blocked: StatusView | null = null;
  function publishBlocked(why: MotionStatus | null): void {
    blocked = why && statusView(why);
    s.telemetry({ vergence_blocked: blocked });
  }

  function refusal(): MotionStatus | null {
    const o = optics();
    if (!o) return { kind: "noCameras" };
    if (!o.undistort) return { kind: "uncalibrated", detail: "wide undistort" };
    if (!wide.width) return { kind: "noFrame", detail: "wide" };
    return null;
  }

  function start(by: "manual" | "automatic" = "manual"): boolean {
    if (engaged) {
      if (by === "manual") byHand();
      return true;
    }
    const why = refusal();
    if (why) {
      publishBlocked(why);
      return false;
    }
    let untap = () => {};
    const starting = node = {
      dispose() {
        untap();
        tracks.drop();
        pose.tracked = looping = false;
        nodes.declare();
      },
    };
    try {
      // Seed BEFORE engaging: the pose still reads the sliders here, so the
      // reconstruction reproduces exactly the pose the mirrors hold.
      seedFromPose();
      looping = true;
      nodes.declare();
      untap = nodes.tap(onResult);
      tracks.link();
    } catch (e) {
      node = null;
      starting.dispose();
      throw e;
    }
    engaged = true;
    showDof();
    dofShownAt = -Infinity; // the first pair shows at once
    owner = by;
    notFollowingAt = -Infinity;
    status = hold() ? "paused: scanning" : "hunting";
    s.setState("auto_vergence", true);
    publishBlocked(null);
    publishStatus();
    pose.aim();
    return true;
  }

  /** Runs on `target` until the deadline; one started by hand goes on as it is.
   *  The clock starts only after engagement succeeds. */
  function startAutomatic(target: number): boolean {
    if (!start("automatic")) return false;
    if (owner === "automatic") deadline.arm(target);
    return true;
  }

  /** Manual intent supersedes a deadline, including an already queued expiry. */
  function byHand(): void {
    deadline.clear();
    if (engaged) owner = "manual";
  }

  function stop(): void {
    deadline.clear();
    owner = null;
    if (!engaged && !node) return;
    // FLUSH before disengaging: the pose falls back to the sliders, which
    // must already carry the loop's values or it would jump. `pan` has
    // no slider — it folds into the target ray, which IS where the foveas are
    // now aimed.
    const o = optics();
    if (engaged && o?.undistort) {
      const { verge, shift } = reached();
      s.setState("verge", verge);
      s.setState("shift", shift);
      pose.targetAngle = {
        x: pose.targetAngle.x + pose.dof.pan.x,
        y: pose.targetAngle.y + pose.dof.pan.y,
      };
      pose.target = o.conv.A2P.C(pose.targetAngle, false);
      s.telemetry({ target: pose.target, target_angle: pose.targetAngle });
    }
    // The lanes take the pose themselves before their tracks go.
    engaged = looping = false;
    pose.aim();
    const ending = node;
    node = null;
    ending?.dispose();
    status = "off";
    s.setState("auto_vergence", false);
    publishBlocked(null);
    publishStatus();
    s.telemetry({ vergence_dof: null, vergence_places: { L: null, R: null } });
    moved();
  }

  function stopAutomatic(): void {
    if (owner === "automatic") stop();
  }

  return {
    get engaged() { return engaged; },
    get looping() { return looping; },
    get blocked() { return blocked; },
    /** The pictures the loop matches, known once the cameras are open. */
    sees(pictures: { wide: Size; fovea: Size }) { ({ wide, fovea } = pictures); },
    /** Each eye's `mirror-out` feeds its track, also on a lease that came later. */
    linkTracks() { if (looping) tracks.link(); },
    clearDeadline() { deadline.clear(); },
    declared, sync, start, startAutomatic, byHand, stop, stopAutomatic, stay, set, holdDof, retarget, retune, flown, standing,
  };
}

export type VergenceRun = ReturnType<typeof createVergenceRun>;
