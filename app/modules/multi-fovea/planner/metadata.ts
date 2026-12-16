// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { matToArray } from "@lib/mat";
import type { CalibratedTriple } from "@orchestrator/calibration";

type Inputs = CalibratedTriple["inputs"];

function coefficients(fit: Inputs["LE"]["A2V" | "A2H"]) {
  const { features, targets, expansions, parameters } = fit;
  return { features, targets, expansions, parameters };
}

function extrinsic({ A2V, V2A, A2H, ...metrics }: Inputs["LE"]) {
  return { ...metrics, A2V: coefficients(A2V), V2A: coefficients(V2A), A2H: coefficients(A2H) };
}

export function serializedCalibration({ LE, RE, CI, config }: Inputs) {
  const cal = CI.undistort?.calibration;
  return {
    LE: extrinsic(LE),
    RE: extrinsic(RE),
    CI: cal && {
      date: CI.date, rms: CI.rms, sensor_size: cal.sensor_size,
      camera_matrix: matToArray(cal.camera_matrix), dist_coeffs: matToArray(cal.dist_coeffs),
      rvecs: cal.rvecs.map(matToArray), tvecs: cal.tvecs.map(matToArray),
    },
    config,
  };
}
