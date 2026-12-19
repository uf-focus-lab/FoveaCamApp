// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { setTimeout as sleep } from "node:timers/promises";
import type { MotionLease } from "@orchestrator/motion-node";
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
    const at = (eye: "left" | "right") => {
      const p = pose?.[eye];
      if (!p) return false;
      const mirror = p.mirror?.volts ?? p.volts;
      last[eye] = { command: p.volts, mirror };
      const near = (v: Pt) => Math.abs(v.x - to[eye].x) <= AT_POSE_V && Math.abs(v.y - to[eye].y) <= AT_POSE_V;
      return near(p.volts) && near(mirror);
    };
    const arrived = [at("left"), at("right")];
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

/** Steers each selected mirror onto the LED the wide view found. Each pose
 *  is held for one sample. A fovea that sees the LED at neutral stays there;
 *  the others try poses along the wide ray inside the aim limit, nearest to
 *  neutral first, until they see it. Each mirror is then refined from its
 *  own image until the spot sits inside the ring. A search that fails ends
 *  at neutral. */
export async function aimMirrors(rig: Rig, wide: Pt, settings: LiveSettings, baselineMm: number,
                                 sample: (pose: VoltagePair) => Promise<Views>):
  Promise<{ pose: VoltagePair; search: AimSearch; needs: Partial<Record<LiveEye, number>> }> {
  const eyes = measurementEyes(settings.eye);
  const locked = new Set<LiveEye>();
  const see = (views: Views) => { for (const eye of eyes) if (usable(views[eye])) locked.add(eye); };
  let target = NEUTRAL;
  see(await sample(target));
  let beyond = 0;
  // What each measured eye needs for the LED at infinity, the wide ray's
  // own direction: a property of the LED, never of the limit.
  const needs: Partial<Record<LiveEye, number>> = {};
  const record = (pose: VoltagePair | undefined) => {
    if (pose) for (const eye of eyes) needs[eye] = needOf(pose[side[eye]], 0);
  };
  const refused = (error: unknown) => {
    if (!(error as { outside?: boolean }).outside) throw error;
  };
  const poseAt = (range: number | null) => { try { return { pose: rig.aimPose(wide, range) }; } catch (error) { return { error }; } };
  const infinity = poseAt(null);
  if ("error" in infinity) refused(infinity.error);
  record(infinity.pose ?? (infinity.error as Outside | undefined)?.pose);
  if (locked.size < eyes.length) {
    const candidates: VoltagePair[] = [];
    for (let i = 0; i <= 10; i++) {
      const range = i === 0 ? null : baselineMm / (2 * Math.tan(0.01 * i));
      const found = range === null ? infinity : poseAt(range);
      if (found.pose) candidates.push(found.pose);
      else {
        const error = found.error;
        refused(error);
        // An eye this run does not measure may lie beyond the limit.
        const pose = (error as Outside).pose;
        if (pose && !eyes.some(eye => (error as Outside).needs[eye] !== undefined)) candidates.push(pose);
        else beyond++;
      }
    }
    const reach = (pose: VoltagePair) => Math.max(...eyes.filter(eye => !locked.has(eye))
      .map(eye => Math.max(Math.abs(pose[side[eye]].x), Math.abs(pose[side[eye]].y))));
    candidates.sort((a, b) => reach(a) - reach(b));
    for (const candidate of candidates) {
      if (locked.size === eyes.length) break;
      target = { ...target };
      for (const eye of eyes) if (!locked.has(eye)) target[side[eye]] = candidate[side[eye]];
      see(await sample(target));
    }
  }
  if (locked.size !== eyes.length) return { pose: NEUTRAL, search: beyond ? "outside-limit" : "not-found", needs };
  for (let pass = 0; pass < 6; pass++) {
    const views = await sample(target);
    if (eyes.every(eye => views[eye]?.inside)) break;
    const next = { ...target };
    for (const eye of eyes) {
      const view = views[eye];
      if (!usable(view)) return { pose: NEUTRAL, search: "not-found", needs };
      if (view!.inside) continue;
      try { next[side[eye]] = rig.refineAim(eye, target[side[eye]], view!.spot!); }
      catch (error) {
        refused(error);
        return { pose: NEUTRAL, search: "outside-limit", needs };
      }
    }
    target = next;
  }
  return { pose: target, search: "aimed", needs };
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
