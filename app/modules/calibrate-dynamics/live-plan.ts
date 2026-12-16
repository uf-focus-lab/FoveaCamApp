// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { channels, origin } from "@lib/controller-codec";
import type { VisitProgram, VisitStatus, VisitTransport, VisitEvent } from "@orchestrator/visit-controller";
import { earliestTrigger, type EyeBudget } from "../multi-fovea/planner/schedule";
import type { Axis, Spot } from "./analysis";

export const LIVE_EYES = ["L", "R"] as const;
export const LIVE_AXES = ["x", "y"] as const;
export type LiveEye = typeof LIVE_EYES[number];
export const SWEEP_US = 50_000;
export const VISITS_PER_AXIS = 26;
export const MAX_AMPLITUDE_V = 4;
export const FRAME_MATCH_US = 2_500;

export type LiveSettings = { study?: "timing" | "response"; autoAlign?: boolean; eye?: LiveEye | "both"; hz: number; dutyPct: number; thresholdPct: number; amplitudeV: number; gainDb: number };

export function measurementEyes(eye: LiveSettings["eye"]): readonly LiveEye[] {
  if (eye === undefined || eye === "both") return LIVE_EYES;
  if (eye === "L" || eye === "R") return [eye];
  throw new Error("Select left, right or both mirrors");
}

export function validateLiveSettings({ study, eye, hz, dutyPct, thresholdPct, amplitudeV, gainDb }: LiveSettings) {
  measurementEyes(eye);
  if (study !== undefined && study !== "timing" && study !== "response") throw new Error("Unknown calibration study");
  if (!(hz >= 200 && hz <= 2000 &&
      dutyPct >= 0.1 && dutyPct <= 10 && thresholdPct > 0 && thresholdPct < 100 &&
      amplitudeV >= 0.25 && amplitudeV <= MAX_AMPLITUDE_V && gainDb >= 0 && gainDb <= 30))
    throw new Error("Check the PWM, threshold, gain and scan amplitude settings");
}

export function atCenter(status: VisitStatus, { bias, dv }: VisitTransport, center = origin) {
  return [center.left, center.right].flatMap(p => channels(p, bias, dv)).every((v, i) => status.pose[i] === v);
}

export function isNeutral(status: VisitStatus, link: VisitTransport) {
  return atCenter(status, link, origin);
}

export function calibrationRail(link: VisitTransport) {
  return Math.min(link.dv, 2 * link.bias, 2 * (200 - link.bias));
}

export function calibrationVisit(
  axis: Axis, index: number, startUs: number, settings: LiveSettings,
  cameras: Record<LiveEye, EyeBudget>, limits: VisitStatus, link: VisitTransport, center = origin,
) {
  validateLiveSettings(settings);
  const { amplitudeV, hz } = settings;
  const rail = calibrationRail(link);
  if (![center.left, center.right].every(p => Math.max(Math.abs(p.x), Math.abs(p.y)) + amplitudeV + 0.01 <= rail)) throw new Error("Scan would reach a controller rail");
  const pulseUs = Math.round(0.5e6 / hz);
  const count = Math.min(8, limits.maxMarkers);
  if (count < 8) throw new Error("Controller needs capacity for eight exposure markers per visit");
  const eyes = measurementEyes(settings.eye);
  let spacingUs = 0;
  for (const eye of eyes) {
    const budget = cameras[eye];
    if (!(pulseUs >= budget.minPulseUs && pulseUs <= budget.maxPulseUs))
      throw new Error(eye + " cannot expose for " + pulseUs + " µs. Lower the LED frequency.");
    spacingUs = Math.max(spacingUs, earliestTrigger({ triggerUs: 0, endUs: pulseUs }, pulseUs, budget));
  }
  if (!Number.isSafeInteger(spacingUs)) throw new Error("Camera readout timing is unavailable");
  // Spread observations across both arms and the free-running LED phase.
  const spacing = Math.max(21_541, spacingUs + 5_000);
  const first = 73_421 + (index * 9_517) % SWEEP_US;
  const markers = Array.from({ length: count }, (_, i) => ({
    tOffsetUs: first + i * spacing + ((index + 1) * (i + 3) * 1039) % 4_000, pulseUs,
    cameras: [...eyes],
  }));
  const periodUs = 2 * SWEEP_US;
  const durationUs = Math.ceil((markers.at(-1)!.tOffsetUs + pulseUs + spacing) / periodUs) * periodUs;
  if (durationUs > Math.min(1_000_000, limits.maxDurationUs))
    throw new Error("Camera cannot complete a calibration visit at the verified readout rate");
  const sample = (tOffsetUs: number, v: number) => {
    const offset = (p: typeof origin.left) => ({ ...p, [axis]: p[axis] + v });
    return { tOffsetUs, left: settings.eye === "R" ? center.left : offset(center.left),
      right: settings.eye === "L" ? center.right : offset(center.right) };
  };
  const samples = [sample(0, 0)];
  for (let t = SWEEP_US / 2, sign = 1; t < durationUs; t += SWEEP_US, sign *= -1)
    samples.push(sample(t, sign * amplitudeV));
  samples.push(sample(durationUs, 0));
  if (samples.length > limits.maxSamples || 1000 * 2 * amplitudeV / SWEEP_US > 0.16)
    throw new Error("Calibration trajectory exceeds the sample or slew limit");
  return { visit: index + 1, schedule: { startUs, endUs: startUs + durationUs, markers },
    motion: { samples } } satisfies VisitProgram;
}

export function reversalAt(startUs: number, timeUs: number) {
  const first = startUs + SWEEP_US / 2;
  return first + 2 * SWEEP_US * Math.round((timeUs - first) / (2 * SWEEP_US));
}

export type LiveDetection = { atNs: bigint; spot?: Spot; invalid?: string };

export function matchExposure(eye: LiveEye, event: VisitEvent, detections: LiveDetection[], offsetNs: bigint, hz: number) {
  const edge = event.edges[eye];
  if (event.status || event.invalidReason || !edge ||
      ![event.triggerUs, event.triggerEndUs, edge.riseUs, edge.fallUs].every(Number.isSafeInteger) ||
      event.triggerUs <= 0 || event.triggerEndUs <= event.triggerUs ||
      edge.riseUs < event.triggerUs || edge.fallUs <= edge.riseUs ||
      (edge.fallUs - edge.riseUs) * hz < 0.35e6 || (edge.fallUs - edge.riseUs) * hz > 0.65e6)
    return { reason: "Missing or inconsistent exposure strobe" } as const;

  // The triggered sensor timestamp follows the trailing trigger edge.
  // Strobe edges measure integration and stay in the controller's clock.
  const windowNs = BigInt(FRAME_MATCH_US) * 1000n;
  const endNs = offsetNs + BigInt(event.triggerEndUs) * 1000n;
  const candidates = detections.filter(f => f.atNs >= endNs - windowNs && f.atNs <= endNs + windowNs);
  if (candidates.length !== 1)
    return { reason: candidates.length ? "Ambiguous camera timestamp" : "No matching camera frame" } as const;
  const { invalid, spot } = candidates[0];
  if (invalid) return { reason: invalid } as const;
  return { observation: { ...edge, spot } } as const;
}
