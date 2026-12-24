// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Keeps an eye pair's drift current from matches an app makes anyway: takes
// one pose's batch at a time and says whether to steer with a new drift. It
// never writes a calibration; no app feeds it yet.
// spec: docs/spec/application/calibration.md#online-drift

import {
  appliedParameters, createDriftAccumulator, driftFault, driftFrom, PINNED_SIGMA, parametersOf,
  type AccumulatorOptions, type DriftEstimate, type DriftFault, type DriftParameter, type MatchSample,
} from "@lib/drift-solve";
import type { Eye } from "@lib/eyes";
import type { EyeDrifts, PointingDrift } from "@lib/pointing-drift";

/** Largest step one apply may take, rad: a fifth of what an operator may save. */
export const ONLINE_MAX_CHANGE: Record<DriftParameter, number> = {
  gaze: 2e-3, vergence: 2e-3, tiltL: 2e-3, tiltR: 2e-3, rollL: 4e-3, rollR: 4e-3,
};
/** Sigmas a change must exceed; below the sigma that pins a parameter it never counts. */
const SIGNIFICANT = 3;

export type OnlineDecision =
  | { action: "hold"; estimate: DriftEstimate | null; fault: DriftFault | null }
  | { action: "apply"; estimate: DriftEstimate; drift: Record<Eye, PointingDrift> };

export interface OnlineDriftOptions extends AccumulatorOptions {
  /** The drift the eyes steer with now. */
  inForce: EyeDrifts;
}

export function createOnlineDrift({ inForce, ...options }: OnlineDriftOptions) {
  const seen = createDriftAccumulator(options);

  const significant = (estimate: DriftEstimate) => {
    const now = parametersOf(inForce);
    return appliedParameters(estimate).some(name => {
      const { value, sigma } = estimate.parameters[name];
      return Math.abs(value - now[name]) > Math.max(SIGNIFICANT * sigma, PINNED_SIGMA[name]);
    });
  };

  return {
    get inForce() {
      return inForce;
    },
    /** One settled pose's matches. An applied drift counts as in force from here on. */
    offer(samples: readonly MatchSample[]): OnlineDecision {
      seen.add(samples);
      const estimate = seen.estimate();
      const fault = driftFault(estimate, inForce, ONLINE_MAX_CHANGE);
      if (!estimate || fault || !significant(estimate)) return { action: "hold", estimate, fault };
      const drift = driftFrom(estimate, inForce);
      inForce = drift;
      return { action: "apply", estimate, drift };
    },
    /** The operator saved or cleared a drift, or the rig was touched: start over. */
    reset(drift: EyeDrifts): void {
      inForce = drift;
      seen.reset();
    },
  };
}
