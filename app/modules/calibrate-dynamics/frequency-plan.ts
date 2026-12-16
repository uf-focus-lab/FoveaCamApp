// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { origin } from "@lib/controller-codec";
import type { VisitProgram, VisitStatus, VisitTransport } from "@orchestrator/visit-controller";
import { earliestTrigger, type EyeBudget } from "../multi-fovea/planner/schedule";
import { calibrationRail, MAX_AMPLITUDE_V, measurementEyes, validateLiveSettings,
  type LiveEye, type LiveSettings } from "./live-plan";

export const VISITS_PER_BLOCK = 12;
const EXPOSURES = 8;
const angles = [0, 45, 90, 135] as const;
const sineHz = [5, 10, 20, 30, 40] as const;
export type FrequencyBlock = {
  angleDeg: typeof angles[number];
  waveform: "sine" | "triangle";
  frequencyHz: number;
  amplitudeV: number;
};

// Allow for DAC rounding on both axes. Even the shortest sine segment
// (625 µs) has room for 2 differential counts per axis below 0.16 V/ms.
function peak(waveform: FrequencyBlock["waveform"], hz: number, amplitudeV: number) {
  return Math.min(amplitudeV, MAX_AMPLITUDE_V - 0.01, waveform === "triangle" ? 4 : 145 / (2 * Math.PI * hz));
}

export function frequencyBlocks(amplitudeV: number): FrequencyBlock[] {
  if (!(amplitudeV >= 0.25 && amplitudeV <= MAX_AMPLITUDE_V)) throw new Error("Invalid response amplitude");
  return angles.flatMap(angleDeg => [
    ...sineHz.map(frequencyHz => ({ angleDeg, frequencyHz, waveform: "sine" as const,
      amplitudeV: peak("sine", frequencyHz, amplitudeV) })),
    { angleDeg, frequencyHz: 10, waveform: "triangle" as const, amplitudeV: peak("triangle", 10, amplitudeV) },
  ]);
}

// At 30 Hz, 100 uniform knots span three cycles. Every timestamp is an
// integer number of microseconds, with no cumulative phase rounding.
const knotUs = (hz: number) => hz === 30 ? 1000 : 1e6 / (40 * hz);

/** First-order hold scales a sine's fundamental by sinc². Triangle
 * corners are reproduced exactly and need no interpolation correction. */
export function sineFundamentalScale(block: FrequencyBlock) {
  if (block.waveform === "triangle") return 1;
  const x = Math.PI * block.frequencyHz * knotUs(block.frequencyHz) / 1e6;
  return (Math.sin(x) / x) ** 2;
}

/** The firmware evaluates elapsed time from schedule.startUs. Both
 * waveforms cross the aligned center in the positive direction at t=0. */
export function frequencyVisit(
  block: FrequencyBlock, index: number, startUs: number, settings: LiveSettings,
  cameras: Record<LiveEye, EyeBudget>, limits: VisitStatus, link: VisitTransport, center = origin,
) {
  validateLiveSettings(settings);
  const { angleDeg, waveform, frequencyHz, amplitudeV } = block;
  if (!angles.includes(angleDeg) ||
      !(waveform === "sine" ? sineHz.some(hz => hz === frequencyHz) : waveform === "triangle" && frequencyHz === 10) ||
      !(amplitudeV > 0 && amplitudeV <= peak(waveform, frequencyHz, settings.amplitudeV)))
    throw new Error("Unsupported response waveform, frequency or slew");
  const rail = calibrationRail(link);
  if (![center.left, center.right].every(p => Math.max(Math.abs(p.x), Math.abs(p.y)) + amplitudeV + 0.01 <= rail))
    throw new Error("Response scan would reach a controller rail");
  if (limits.maxMarkers < EXPOSURES) throw new Error("Response scan needs eight markers per visit");

  const eyes = measurementEyes(settings.eye);
  const ledPeriodUs = 1e6 / settings.hz;
  const pulseUs = Math.round(ledPeriodUs / 2);
  let gapUs = 0;
  for (const eye of eyes) {
    const budget = cameras[eye];
    if (!(pulseUs >= budget.minPulseUs && pulseUs <= budget.maxPulseUs))
      throw new Error(eye + " cannot expose for " + pulseUs + " µs");
    gapUs = Math.max(gapUs, earliestTrigger({ triggerUs: 0, endUs: pulseUs }, pulseUs, budget));
  }
  if (!Number.isSafeInteger(gapUs)) throw new Error("Camera readout timing is unavailable");

  // Odd strides visit all eight phase sectors. Interleave twelve subslots
  // across visits. Stagger the LED phase separately, even when both clocks
  // are exactly commensurate. A correction can cost at most one PWM period
  // between consecutive markers, plus a microsecond of timestamp rounding.
  const periodUs = 1e6 / frequencyHz;
  const sectorUs = periodUs / EXPOSURES;
  let stride = Math.ceil((gapUs + ledPeriodUs + 1_000) / sectorUs);
  if (stride % 2 === 0) stride++;
  const visit = index % VISITS_PER_BLOCK;
  const firstUs = 65_000 + ((5 * visit) % VISITS_PER_BLOCK + 0.5) * sectorUs / VISITS_PER_BLOCK;
  const markers = Array.from({ length: EXPOSURES }, (_, i) => {
    // Spread slow sweeps across two cycles. This weakens aliases at
    // the visit repetition rate while still sampling every sector once.
    const sector = stride === 1 ? [0, 1, 4, 5, 6, 7, 10, 11][i] : i * stride;
    const idealUs = firstUs + sector * sectorUs;
    const ledCycles = (i * (2 * (visit % 4) + 1) + visit * 19 / VISITS_PER_BLOCK) / EXPOSURES;
    const tOffsetUs = Math.round((Math.round(idealUs / ledPeriodUs - ledCycles) + ledCycles) * ledPeriodUs);
    return { tOffsetUs, pulseUs, cameras: [...eyes] };
  });
  const epochUs = frequencyHz === 30 ? 100_000 : periodUs;
  const finishUs = markers.at(-1)!.tOffsetUs + pulseUs + gapUs + 5_000;
  const durationUs = Math.ceil(finishUs / epochUs) * epochUs;
  if (!(durationUs <= Math.min(1_000_000, limits.maxDurationUs)))
    throw new Error("Camera readout exceeds response visit duration");

  const dx = angleDeg === 90 ? 0 : Math.cos(angleDeg * Math.PI / 180);
  const dy = angleDeg === 0 ? 0 : Math.sin(angleDeg * Math.PI / 180);
  function sample(tOffsetUs: number, value: number) {
    const move = (p: typeof origin.left) => ({ x: p.x + dx * value, y: p.y + dy * value });
    return { tOffsetUs, left: settings.eye === "R" ? center.left : move(center.left),
      right: settings.eye === "L" ? center.right : move(center.right) };
  }
  const samples = [sample(0, 0)];
  if (waveform === "triangle") {
    for (let t = periodUs / 4, sign = 1; t < durationUs; t += periodUs / 2, sign *= -1)
      samples.push(sample(t, sign * amplitudeV));
  } else {
    for (let t = knotUs(frequencyHz); t < durationUs; t += knotUs(frequencyHz))
      samples.push(sample(t, amplitudeV * Math.sin(2 * Math.PI * frequencyHz * t / 1e6)));
  }
  samples.push(sample(durationUs, 0));
  if (samples.length > limits.maxSamples) throw new Error("Response visit exceeds controller sample limit");
  return { visit: index + 1, schedule: { startUs, endUs: startUs + durationUs, markers },
    motion: { samples } } satisfies VisitProgram;
}
