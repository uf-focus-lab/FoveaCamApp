// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// MIT license.

import { normalizeScanPhase, SCAN_HZ_RANGE, sweepUs } from "@modules/mirror-link/scan";
import { MAX_EXPOSURE_OFFSET_US, MAX_MULTI_FOVEA_SCAN_HZ } from "../contract";
import { ringTiming } from "./ring";
import { linearTiming } from "./linear";
import { objectTiming } from "./object";
import type { VisitScan } from "./scan";
import type { TargetDefinition } from "./targets";

export { ringMargin } from "./ring";

function scanMarker(p: VisitScan, periodUs: number) {
  if (!(p.scan_hz >= SCAN_HZ_RANGE.min && p.scan_hz <= MAX_MULTI_FOVEA_SCAN_HZ) || !Number.isFinite(p.scan_phase))
    throw new Error("Invalid scan frequency or phase");
  const [a, b] = p.scan_window;
  if (!(a >= 0 && b > a && b <= 1)) throw new Error("Invalid exposure window");
  const from = Math.round(a * periodUs);
  const pulseUs = Math.round(b * periodUs) - from;
  if (pulseUs < 1) throw new Error("Exposure window is shorter than one microsecond");
  return { tOffsetUs: from, pulseUs };
}

export function validateScanProfile(p: VisitScan): void {
  scanMarker(p, sweepUs(p.scan_hz));
}

export function earliestTrigger(previous: PreviousExposure, pulseUs: number, camera: EyeBudget) {
  const readyUs = previous.endUs + camera.guardUs;
  return Math.ceil(Math.max(
    previous.triggerUs + 1e6 / camera.maxFps,
    previous.endUs + Math.max(1, camera.guardUs),
    readyUs + camera.readoutUs - (camera.overlap ? pulseUs : 0),
  ));
}

function waveformSlotUs(profile: VisitScan, originUs: number, earliestUs: number) {
  const periodUs = 1e6 / profile.scan_hz;
  const phase = normalizeScanPhase(profile.scan_phase) / (2 * Math.PI);
  const elapsedUs = earliestUs - originUs;
  const cycle = Math.floor(elapsedUs / periodUs - phase);
  // Quantize each deadline from the run origin so rounding a single period
  // to the MCU's microsecond clock cannot accumulate phase error.
  const slotUs = Math.round((cycle + phase) * periodUs);
  return originUs + (slotUs >= elapsedUs ? slotUs : Math.round((cycle + 1 + phase) * periodUs));
}

function waveformPhaseUs(profile: VisitScan) {
  return Math.round(normalizeScanPhase(profile.scan_phase) * (1e6 / profile.scan_hz) / (2 * Math.PI));
}

type Eye = "L" | "R";
const strobeGuardUs = 2_000;

export type MirrorKinetics = { ringLeadUs: number };
export type EyeBudget = {
  minPulseUs: number;
  maxPulseUs: number;
  maxFps: number;
  readoutUs: number;
  overlap: boolean;
  guardUs: number;
  timedUs?: number;
};
export type PreviousExposure = { triggerUs: number; endUs: number };
export type ScheduleInput = Pick<TargetDefinition, "eyes" | "program"> & {
  runOriginUs: number;
  entryUs: number;
  objectSettleUs?: number;
  shortObjectSettleUs?: number;
  triggerDelayUs?: number;
  kinetics?: MirrorKinetics;
  ringJoinPhaseUs?: number;
  exitUs: number;
  stationaryObject?: boolean;
  strobeToleranceUs?: number;
  bankFreeUs: number;
  previousEndUs: number;
  previousCloseUs?: number;
  handoffUs?: number;
  stretchTransfer?: boolean;
  preparationUs: number;
  previous: Partial<Record<Eye, PreviousExposure>>;
  cameras: Record<Eye, EyeBudget>;
};

type ScanProgram = Exclude<TargetDefinition["program"], { kind: "object" }>;

export function scheduledProfile(program: ScanProgram): VisitScan {
  return program.kind === "ring" ? { ...program.profile, scan_window: [0, 1] } : program.profile;
}

export function programTiming(program: TargetDefinition["program"], objectSettleUs = 0, triggerDelayUs = 0,
                              approachUs = 0, kinetics?: MirrorKinetics, eyes: TargetDefinition["eyes"] = "stereo") {
  const profile = program.kind === "object" ? null : scheduledProfile(program);
  if (!Number.isSafeInteger(triggerDelayUs) || Math.abs(triggerDelayUs) > MAX_EXPOSURE_OFFSET_US)
    throw new Error("Invalid global exposure offset");
  const leftUs = program.kind === "object" ? program.exposureUs : 0;
  const rightUs = program.kind === "object" ? program.rightExposureUs ?? leftUs : 0;
  const separate = program.kind === "object" && eyes === "stereo" && leftUs !== rightUs;
  const periodUs = program.kind !== "object" ? sweepUs(program.profile.scan_hz)
    : separate ? leftUs + strobeGuardUs + rightUs : eyes === "R" ? rightUs : leftUs;
  const window = profile ? scanMarker(profile, periodUs) : { tOffsetUs: 0, pulseUs: periodUs };
  const marker = { ...window, tOffsetUs: window.tOffsetUs + triggerDelayUs };
  // The visit protocol requires sequential markers even with disjoint camera masks.
  const cameras: Eye[] = eyes === "stereo" ? ["L", "R"] : [eyes];
  const markers: (typeof marker & { cameras: Eye[] })[] = separate ? [
    { tOffsetUs: marker.tOffsetUs, pulseUs: leftUs, cameras: ["L"] },
    { tOffsetUs: marker.tOffsetUs + leftUs + strobeGuardUs, pulseUs: rightUs, cameras: ["R"] },
  ] : [{ ...marker, cameras }];
  const timing: { leadUs: number; throughUs: number; entryUs?: number } =
    program.kind === "object" ? objectTiming(periodUs, triggerDelayUs, objectSettleUs)
    : program.kind === "ring" ? ringTiming(program, triggerDelayUs, kinetics)
    : linearTiming(periodUs, marker.tOffsetUs, approachUs);
  return { profile, periodUs, marker, markers, leadUs: timing.leadUs, throughUs: timing.throughUs,
    settleUs: program.kind === "object" ? objectSettleUs : 0,
    entryUs: timing.entryUs ?? approachUs };
}

export function localTiming(input: Pick<ScheduleInput, "program" | "eyes" | "entryUs" | "exitUs" | "objectSettleUs" |
  "triggerDelayUs" | "kinetics" | "ringJoinPhaseUs" | "stationaryObject" | "strobeToleranceUs">) {
  const { program, triggerDelayUs = 0, strobeToleranceUs = 0 } = input;
  const { profile, periodUs, marker, markers, leadUs, throughUs, settleUs, entryUs } =
    programTiming(program, input.objectSettleUs, triggerDelayUs, input.entryUs, input.kinetics, input.eyes);
  if (!Number.isSafeInteger(settleUs) || settleUs < 0) throw new Error("Invalid object settling time");
  // Leave time for the firmware to finish the shutter cycle. The release
  // guard is measured from the last marker, which can outlast the scan.
  const releaseGuardUs = Math.max(strobeGuardUs, strobeToleranceUs + 1_000);
  const lastMarker = markers.at(-1)!;
  const closeUs = lastMarker.tOffsetUs + lastMarker.pulseUs;
  const stationary = program.kind === "object" && input.stationaryObject;
  const exitUs = stationary ? releaseGuardUs : Math.max(input.exitUs, closeUs + releaseGuardUs - throughUs);
  const preUs = entryUs + leadUs;
  const durationUs = preUs + throughUs + exitUs;
  const exposure = { tOffsetUs: preUs + marker.tOffsetUs, pulseUs: marker.pulseUs };
  if (!Number.isSafeInteger(durationUs) || !Number.isSafeInteger(exposure.tOffsetUs) ||
      markers.some(m => !Number.isSafeInteger(m.pulseUs) || m.pulseUs < 1) ||
      exposure.tOffsetUs < 0 || exposure.pulseUs < 1 || exposure.tOffsetUs + exposure.pulseUs > durationUs)
    throw new Error("Exposure outside local trajectory");
  let ringOffsetUs = 0;
  if (program.kind === "ring") {
    const offsetUs = input.ringJoinPhaseUs === undefined
      ? waveformPhaseUs(program.profile) : input.ringJoinPhaseUs + leadUs;
    if (!Number.isSafeInteger(offsetUs)) throw new Error("Invalid ring join phase in microseconds");
    ringOffsetUs = ((offsetUs % periodUs) + periodUs) % periodUs;
  }
  return { profile, periodUs, markers, preUs, durationUs, exposure, settleUs, entryUs, exitUs, triggerDelayUs, ringOffsetUs };
}

export function scheduleVisit(input: ScheduleInput): ReturnType<typeof scheduleVisitAt> {
  if (input.shortObjectSettleUs !== undefined) {
    const short = scheduleVisitAt({ ...input, objectSettleUs: input.shortObjectSettleUs });
    if (short.directHandoff) return short;
  }
  return scheduleVisitAt(input);
}

function scheduleVisitAt(input: ScheduleInput) {
  const { runOriginUs, bankFreeUs, previousEndUs, preparationUs } = input;
  if (![runOriginUs, input.entryUs, input.exitUs, bankFreeUs, previousEndUs, preparationUs].every(Number.isSafeInteger) ||
      input.entryUs < 1 || input.exitUs < 1 || preparationUs < 0)
    throw new Error("Invalid visit timing");
  const { profile, periodUs, markers: offsets, preUs, durationUs, settleUs, entryUs, exitUs, triggerDelayUs,
    ringOffsetUs } = localTiming(input);
  const readyUs = Math.max(runOriginUs, bankFreeUs + preparationUs);
  const splice = input.handoffUs;
  const directHandoff = splice !== undefined && splice >= readyUs && splice < previousEndUs;
  const preparedUs = directHandoff ? splice : Math.max(readyUs, previousEndUs);
  let earliestUs = preparedUs + preUs;
  if (directHandoff) {
    const releaseUs = Math.max(splice, input.previousCloseUs ?? splice);
    earliestUs = Math.max(earliestUs, releaseUs + strobeGuardUs - offsets[0].tOffsetUs);
  }
  for (const marker of offsets) for (const eye of marker.cameras) {
    const camera = input.cameras[eye];
    if (!(camera.maxFps > 0 && Number.isFinite(camera.maxFps)) ||
        ![camera.readoutUs, camera.guardUs].every(t => Number.isFinite(t) && t >= 0))
      throw new Error(eye + " invalid camera timing");
    if (!Number.isSafeInteger(marker.pulseUs) ||
        !(marker.pulseUs >= Math.max(1, camera.minPulseUs) && marker.pulseUs <= camera.maxPulseUs))
      throw new Error(eye + " exposure outside camera limits");
    if (camera.timedUs !== undefined && marker.pulseUs !== camera.timedUs)
      throw new Error(eye + " requires constant Timed exposure");
    const previous = input.previous[eye];
    if (previous) earliestUs = Math.max(earliestUs, earliestTrigger(previous, marker.pulseUs, camera) - marker.tOffsetUs);
  }
  const waveformUs = profile?.scan_mode === "linear" ? waveformSlotUs(profile, runOriginUs, earliestUs) : earliestUs;
  // Use the gap after the preceding motion to ease into the scan. The
  // shutter deadlines (including the strip phase slot) stay fixed.
  const nominalStartUs = waveformUs - preUs;
  const startUs = directHandoff || input.stretchTransfer ? preparedUs : nominalStartUs;
  const stretchUs = nominalStartUs - startUs;
  const endUs = waveformUs + (durationUs - preUs);
  if (![startUs, waveformUs, endUs].every(Number.isSafeInteger)) throw new Error("Visit exceeds the clock range");
  const nextPrevious = { ...input.previous };
  const markers = offsets.map(({ tOffsetUs, pulseUs, cameras }) => {
    const triggerUs = waveformUs + tOffsetUs;
    for (const eye of cameras) nextPrevious[eye] = { triggerUs, endUs: triggerUs + pulseUs };
    return { tOffsetUs: triggerUs - startUs, pulseUs, cameras };
  });
  return { eyes: input.eyes, profile, startUs, waveformUs, endUs, periodUs, entryUs: entryUs + stretchUs,
    settleUs, exitUs, ringOffsetUs, triggerDelayUs, directHandoff,
    ...(stretchUs ? { transferStretchUs: stretchUs } : {}),
    planAtUs: startUs - preparationUs, preparationWaitUs: directHandoff ? 0 : preparedUs - previousEndUs,
    cameraWaitUs: earliestUs - preparedUs - preUs, phaseWaitUs: waveformUs - earliestUs,
    markers, nextPrevious };
}
