// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { MirrorAxisModel } from "@lib/mirror-dynamics";
import type { PeriodicMotionInput } from "@modules/multi-fovea/planner/dynamics/solver";
import trace from "../fixtures/periodic-motion.json";

// Visits 1582–1584 of the Dec 16 Duo recording, clipped at each scheduled splice.
// Columns are µs and optical X/Y radians. The two eyes had the same scene aim.
export function recordedPeriodicInput(): PeriodicMotionInput {
  const axis: MirrorAxisModel = {
    resonanceHz: 317, resonanceBoundsHz: [300, 335], q: 13, qBounds: [10, 16],
    delayUs: 0, timingUncertaintyUs: 100, residualRad: 0,
  };
  return {
    periodUs: 50_000,
    samples: trace.map(([tOffsetUs, x, y]) => ({ tOffsetUs, angles: { left: { x, y }, right: { x, y } } })),
    windows: [6000, 23000, 40000].map(tOffsetUs => ({ tOffsetUs, pulseUs: 10_000, cameras: ["L", "R"] })),
    // Local affine fit to the four voltage channels in the same journal.
    A2V: {
      L: ({x,y}) => ({ x: 917.748542*x + 2.13669*y - .530824, y: -9.614181*x + 1028.7348*y + .880503 }),
      R: ({x,y}) => ({ x: 934.754514*x + 1.853545*y - .161308, y: -1.640893*x + 1057.39674*y - .981582 }),
    },
    voltageLimit: 170, maxSlewVoltsPerMs: 8,
    models: { L: {x: {...axis}, y: {...axis}}, R: {x: {...axis}, y: {...axis}} },
  };
}
