// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { setTimeout as sleep } from "node:timers/promises";
import { eyePose, modelledVolts, type MotionLease } from "@orchestrator/motion-node";
import { hostNowNs } from "@orchestrator/time-align";
import type { AimSearch, AimView, Pt } from "./procedure";
import type { Rig } from "./rig";
import { measurementEyes, NEUTRAL, type LiveEye, type LiveSettings, type VoltagePair } from "./study";

type Views = Partial<Record<LiveEye, AimView>>;
const side = { L: "left", R: "right" } as const;
/** Pose agreement in volts. */
const AT_POSE_V = 0.01;
/** Time the modelled mirror must stay at the target: about five decay times
 *  of a Q 12 resonance near 500 Hz. */
export const SETTLE_MS = 40;
export const STEER_TIMEOUT_MS = 1_500;

const fmt = (p: Pt) => `(${p.x.toFixed(3)}, ${p.y.toFixed(3)}) V`;

/** Holds the mirrors at `to`, in identity calibration, once both the command
 *  and the modelled mirror sit there for `SETTLE_MS`. A live follow streams
 *  holding segments without end, so `held` never applies. */
export async function steer(lease: Pick<MotionLease, "follow" | "poseAt">, to: VoltagePair, signal: AbortSignal,
                            timeoutMs = STEER_TIMEOUT_MS) {
  lease.follow("L", { volts: to.left });
  lease.follow("R", { volts: to.right });
  const start = performance.now();
  let since: number | null = null;
  let last: Record<"left" | "right", { command: Pt; mirror: Pt } | null> = { left: null, right: null };
  for (;;) {
    await sleep(10, undefined, { signal });
    const now = performance.now();
    const pose = lease.poseAt(hostNowNs());
    last = { left: null, right: null };
    const at = (eye: LiveEye) => {
      const command = eyePose(pose, eye)?.volts;
      const mirror = modelledVolts(pose, eye);
      if (!command || !mirror) return false;
      const target = to[side[eye]];
      last[side[eye]] = { command, mirror };
      const near = (v: Pt) => Math.abs(v.x - target.x) <= AT_POSE_V && Math.abs(v.y - target.y) <= AT_POSE_V;
      return near(command) && near(mirror);
    };
    const arrived = [at("L"), at("R")];
    if (arrived.every(Boolean)) {
      since ??= now;
      if (now - since >= SETTLE_MS) return;
    } else since = null;
    if (now - start > timeoutMs) {
      const eye = arrived[0] ? "right" : "left";
      const seen = last[eye];
      throw new Error(`${eye === "left" ? "L" : "R"} mirror did not settle at ${fmt(to[eye])} within ${timeoutMs / 1000} s · ` +
        (seen ? `command ${fmt(seen.command)}, mirror ${fmt(seen.mirror)}` : "no pose from the controller"));
    }
  }
}

/** A spot whose position steers the mirror, even when clipped or too bright. */
const usable = (view: AimView | undefined) => !!view?.spot && view.rejection !== "multiple";

/** Volts an eye needs to aim at the LED: `lo` = `hi` once the LED's
 *  distance is known, else the span over the working distances searched. */
export type AimNeed = { lo: number; hi: number };

/** Working distances the search tries, mm: infinity first, then rays
 *  converging by 0.01 rad steps over the baseline. */
const distances = (baselineMm: number, steps: number) =>
  [null, ...Array.from({ length: steps }, (_, i) => baselineMm / (2 * Math.tan(0.1 * (i + 1) / steps)))];

/** Steers each selected mirror onto the LED the wide view found. Each pose
 *  is held for one sample. A fovea that sees the LED at neutral stays there;
 *  the others try poses along the wide ray inside the aim limit, nearest to
 *  neutral first, until they see it. Each mirror that sees the LED is then
 *  refined from its own image until the spot sits inside the ring; one that
 *  never does stays at neutral and fails the search, the others stay aimed.
 *  Each eye's need is the volts of the pose its aim uses: its own aimed pose,
 *  else its pose at the distance an aimed eye places the LED, else the span
 *  over the searched distances. */
export async function aimMirrors(rig: Rig, wide: Pt, settings: LiveSettings, baselineMm: number,
                                 sample: (pose: VoltagePair) => Promise<Views>):
  Promise<{ pose: VoltagePair; search: AimSearch; needs: Partial<Record<LiveEye, AimNeed>>; unaimed: LiveEye[] }> {
  const eyes = measurementEyes(settings.eye);
  const locked = new Set<LiveEye>();
  const see = (views: Views) => { for (const eye of eyes) if (usable(views[eye])) locked.add(eye); };
  let target = NEUTRAL;
  see(await sample(target));
  const refused = (error: unknown) => {
    if (!(error as { outside?: boolean }).outside) throw error;
  };
  // Every searched distance's pose, the limit's refusal kept apart: the
  // need is a property of the LED, never of the limit.
  const rays = distances(baselineMm, 10).map(range => {
    try { return { range, pose: rig.aimPose(wide, range), over: {} as Partial<Record<LiveEye, number>> }; }
    catch (error) {
      refused(error);
      const out = error as Outside;
      return { range, pose: out.pose ?? null, over: out.needs ?? {} };
    }
  });
  const fine = distances(baselineMm, 100).flatMap(range => {
    try { return [rig.aimPose(wide, range)]; }
    catch (error) { refused(error); return (error as Outside).pose ? [(error as Outside).pose!] : []; }
  });
  let beyond = 0;
  if (locked.size < eyes.length) {
    // Each eye flies its side of a ray only while that side is inside the limit.
    const candidates = rays.flatMap(ray => {
      if (!ray.pose) { beyond++; return []; }
      if (eyes.some(eye => ray.over[eye] !== undefined)) beyond++;
      return [{ pose: ray.pose, over: ray.over }];
    });
    const reach = ({ pose }: { pose: VoltagePair }) => Math.max(...eyes.filter(eye => !locked.has(eye))
      .map(eye => Math.max(Math.abs(pose[side[eye]].x), Math.abs(pose[side[eye]].y))));
    candidates.sort((a, b) => reach(a) - reach(b));
    for (const candidate of candidates) {
      if (locked.size === eyes.length) break;
      const moving = eyes.filter(eye => !locked.has(eye) && candidate.over[eye] === undefined);
      if (!moving.length) continue;
      target = { ...target };
      for (const eye of moving) target[side[eye]] = candidate.pose[side[eye]];
      see(await sample(target));
    }
  }
  const aimed = eyes.filter(eye => locked.has(eye));
  let failure: AimSearch | null = aimed.length === eyes.length ? null : beyond ? "outside-limit" : "not-found";
  for (const eye of eyes) if (!locked.has(eye)) target = { ...target, [side[eye]]: NEUTRAL[side[eye]] };
  for (let pass = 0; pass < 6 && aimed.length; pass++) {
    const views = await sample(target);
    if (aimed.every(eye => views[eye]?.inside)) break;
    const next = { ...target };
    for (const eye of [...aimed]) {
      const view = views[eye];
      const drop = (why: AimSearch) => {
        aimed.splice(aimed.indexOf(eye), 1);
        next[side[eye]] = NEUTRAL[side[eye]];
        failure ??= why;
      };
      if (!usable(view)) { drop("not-found"); continue; }
      if (view!.inside) continue;
      try { next[side[eye]] = rig.refineAim(eye, target[side[eye]], view!.spot!); }
      catch (error) { refused(error); drop("outside-limit"); }
    }
    target = next;
  }
  // The distance an aimed eye places the LED at: the fine ray its pose sits nearest.
  const placed = aimed.length ? fine.reduce((best, pose) => {
    const miss = (p: VoltagePair) => Math.max(...aimed.map(eye =>
      Math.hypot(p[side[eye]].x - target[side[eye]].x, p[side[eye]].y - target[side[eye]].y)));
    return miss(pose) < miss(best) ? pose : best;
  }) : null;
  const needs: Partial<Record<LiveEye, AimNeed>> = {};
  for (const eye of eyes) {
    const own = aimed.includes(eye) ? target[side[eye]] : placed?.[side[eye]];
    if (own) { const v = needOf(own, 0); needs[eye] = { lo: v, hi: v }; continue; }
    const spanV = rays.flatMap(r => r.pose ? [needOf(r.pose[side[eye]], 0)] : []);
    if (spanV.length) needs[eye] = { lo: Math.min(...spanV), hi: Math.max(...spanV) };
  }
  return { pose: target, search: failure ?? "aimed", needs, unaimed: eyes.filter(eye => !aimed.includes(eye)) };
}

/** An aim the limit refuses: the pose found and the volts each refused eye needs. */
export type Outside = Error & { outside: true; pose?: VoltagePair; needs: Partial<Record<LiveEye, number>> };
const needOf = (volts: Pt, amplitudeV: number) => Math.max(Math.abs(volts.x), Math.abs(volts.y)) + amplitudeV;

/** Throws, marked `outside`, when `pose` plus the drive amplitude leaves the envelope. */
export function checkEnvelope(eye: LiveEye, volts: Pt, envelopeV: number, amplitudeV: number) {
  const need = needOf(volts, amplitudeV);
  if (!(need <= envelopeV))
    throw Object.assign(new Error(`${eye} aim (${volts.x.toFixed(2)}, ${volts.y.toFixed(2)}) V and the ${amplitudeV} V drive leave the ${envelopeV} V aim limit`),
      { outside: true as const, needs: { [eye]: need } });
  return volts;
}

/** Both eyes' pose, or a throw, marked `outside`, that carries the pose
 *  and the volts every eye past the envelope would need. */
export function checkPoseWithin(pose: VoltagePair, envelopeV: number, amplitudeV: number): VoltagePair {
  const needs: Partial<Record<LiveEye, number>> = {};
  for (const eye of ["L", "R"] as const) {
    const need = needOf(pose[side[eye]], amplitudeV);
    if (!(need <= envelopeV)) needs[eye] = need;
  }
  const over = Object.entries(needs);
  if (over.length) throw Object.assign(new Error(over.map(([eye, v]) => `${eye} needs ${v!.toFixed(1)} V`).join(", ") +
    ` · aim limit ${envelopeV} V`), { outside: true as const, pose, needs });
  return pose;
}
