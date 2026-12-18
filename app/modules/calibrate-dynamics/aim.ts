// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { setTimeout as sleep } from "node:timers/promises";
import type { MotionLease } from "@orchestrator/motion-node";
import { hostNowNs } from "@orchestrator/time-align";
import type { AimView, Pt } from "./procedure";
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

/** Steers each selected mirror onto the LED the wide view found: a fovea
 *  that already sees it at neutral stays there, the others search along the
 *  wide ray in steps of disparity until they see it, then each mirror is
 *  refined from its own image until the spot sits inside the ring. */
export async function aimMirrors(rig: Rig, wide: Pt, settings: LiveSettings, baselineMm: number,
                                 sample: (pose: VoltagePair) => Promise<Views>) {
  const eyes = measurementEyes(settings.eye);
  const locked = new Set<LiveEye>();
  let target = NEUTRAL;
  for (let i = -1; i <= 10 && locked.size < eyes.length; i++) {
    if (i >= 0) {
      const range = i === 0 ? null : baselineMm / (2 * Math.tan(0.01 * i));
      const candidate = rig.aimPose(wide, range);
      target = { ...target };
      for (const eye of eyes) if (!locked.has(eye)) target[side[eye]] = candidate[side[eye]];
    }
    const views = await sample(target);
    for (const eye of eyes) if (views[eye]?.spot && !views[eye]!.rejection) locked.add(eye);
  }
  if (locked.size !== eyes.length) return target;
  for (let pass = 0; pass < 6; pass++) {
    const views = await sample(target);
    if (eyes.every(eye => views[eye]?.inside)) return target;
    target = { ...target };
    for (const eye of eyes) {
      const view = views[eye];
      if (!view?.spot || view.rejection) return target;
      if (!view.inside) target[side[eye]] = rig.refineAim(eye, target[side[eye]], view.spot);
    }
  }
  return target;
}
