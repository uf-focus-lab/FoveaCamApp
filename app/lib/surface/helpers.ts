// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The workers a page may ask the surface worker to start, by name only.
import DynamicsReader from "@modules/calibrate-dynamics/reader.worker.ts?worker";
import LedDetector from "@modules/multi-fovea/auto-detect.worker.ts?worker";
import RawGain from "@modules/multi-fovea/raw-gain.worker.ts?worker";
import StereoAdjust from "@modules/multi-fovea/stereo-adjust.worker.ts?worker";

export const HELPERS = {
  "dynamics-reader": DynamicsReader,
  "led-detector": LedDetector,
  "raw-gain": RawGain,
  "stereo-adjust": StereoAdjust,
};
export type HelperName = keyof typeof HELPERS;
