// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { CameraLease } from "@orchestrator/registry";
import type { FoveaGains, FrameGain, VisitGain } from "../contract";
import type { Eye } from "./rig";
import type { Target, TargetDefinition } from "./targets";

type Leases = Record<Eye, CameraLease>;
type Minimum = Partial<Record<Eye, number>>;
const eyes = ["L", "R"] as const;
// Camera gain readback can round the requested dB to a supported step.
const gainToleranceDb = 0.1;
const autoTargetLuma = 0.70;

export function foveaGains(leases: Leases): FoveaGains {
  const read = (eye: Eye) => {
    const { camera } = leases[eye];
    const available = !!camera.gain_available;
    const { min, max } = available ? camera.gain_range : { min: 0, max: 0 };
    return { min, max, value: available ? camera.gain : 0 };
  };
  return { L: read("L"), R: read("R") };
}

export function checkGains(target: TargetDefinition, limits: FoveaGains) {
  if (!target.camera) return;
  for (const eye of eyes) {
    if (target.eyes !== "stereo" && target.eyes !== eye) continue;
    const { gainDb } = target.camera[eye];
    const { min, max } = limits[eye];
    if (!(gainDb >= min && gainDb <= max)) throw new Error(eye + " gain outside camera range");
  }
}

export class RollingGains {
  private readonly requested: Minimum = {};
  private readonly physical: Record<Eye, number | null> = { L: null, R: null };

  private readonly automatic = new Map<string, { enabledSince: number } & Partial<Record<Eye, { endUs: number; gainDb: number }>>>();

  constructor(private readonly leases: Leases, private readonly limits: FoveaGains) {}

  private targetGain(target: TargetDefinition, eye: Eye) {
    const setting = target.camera?.[eye];
    return setting?.autoGain ? this.limits[eye].min : setting?.gainDb ?? this.limits[eye].value;
  }

  private learned({ id, enabledSince }: Target) {
    const entry = this.automatic.get(id);
    return entry?.enabledSince === enabledSince ? entry : undefined;
  }

  minimum(targets: readonly Target[]): Minimum {
    const active = new Set(targets.filter(t => t.enabled).map(t => t.id));
    for (const id of this.automatic.keys()) if (!active.has(id)) this.automatic.delete(id);
    const result: Minimum = {};
    for (const target of targets) {
      if (!target.enabled) continue;
      for (const eye of eyes) {
        if (target.eyes !== "stereo" && target.eyes !== eye) continue;
        if (!target.camera?.[eye].autoGain) delete this.automatic.get(target.id)?.[eye];
        const gainDb = this.targetGain(target, eye);
        result[eye] = Math.min(result[eye] ?? gainDb, gainDb);
      }
    }
    return result;
  }

  needsUpdate(minimum: Minimum) {
    return eyes.some(eye => minimum[eye] !== undefined && this.requested[eye] !== minimum[eye]);
  }

  // Called only after the executor has drained accepted exposures and readout.
  async apply(minimum: Minimum) {
    for (const eye of eyes) {
      const requested = minimum[eye];
      if (requested === undefined || this.requested[eye] === requested) continue;
      const lease = this.leases[eye];
      await lease.reconfigure(() => {
        const { camera } = lease;
        if (camera.gain_auto_available) {
          if (camera.gain_auto !== "Off") camera.gain_auto = "Off";
          if (camera.gain_auto !== "Off") throw new Error(eye + " camera refused manual gain");
        }
        if (camera.gain_available) {
          if (camera.gain !== requested) camera.gain = requested;
          const actual = camera.gain;
          if (!(Math.abs(actual - requested) <= gainToleranceDb))
            throw new Error(eye + " camera did not accept requested gain");
          this.physical[eye] = actual;
        }
      });
      this.requested[eye] = requested;
    }
    return { requested: { ...this.requested }, physical: { ...this.physical } };
  }

  observe(target: Target, eye: Eye, endUs: number, frameGain: FrameGain, luma: number) {
    if (!frameGain.auto || frameGain.physicalGainDb === null || !(luma >= 0 && luma <= 1)) return false;
    const previous = this.learned(target) ?? { enabledSince: target.enabledSince };
    if (previous[eye] && previous[eye].endUs >= endUs) return false;
    const { min, max } = this.limits[eye];
    const estimate = luma > 0 ? frameGain.physicalGainDb + 20 * Math.log10(autoTargetLuma / luma) : max;
    previous[eye] = { endUs, gainDb: Math.max(min, Math.min(max, estimate)) };
    this.automatic.set(target.id, previous);
    return true;
  }

  forVisit(target: Target): VisitGain {
    const gain: VisitGain = {};
    for (const eye of eyes) {
      if (target.eyes !== "stereo" && target.eyes !== eye) continue;
      const auto = target.camera?.[eye].autoGain;
      const requestedGainDb = (auto ? this.learned(target)?.[eye]?.gainDb : undefined) ?? this.targetGain(target, eye);
      const physicalGainDb = this.physical[eye];
      gain[eye] = { requestedGainDb, physicalGainDb,
        digitalGainDb: physicalGainDb === null ? 0 : requestedGainDb - physicalGainDb, ...(auto && { auto: true }) };
    }
    return gain;
  }
}
