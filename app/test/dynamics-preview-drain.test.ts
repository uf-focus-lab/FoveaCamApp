// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { expect, it } from "vitest";
import { drainPreview } from "@modules/calibrate-dynamics/live-camera";

it("drains the second camera's queued preview burst before starting the triggered visit", async () => {
  // Sequence numbers from the final preview burst on the physical stereo rig.
  const burst = [340n, 342n, 344n, 346n, 348n, 349n, 351n, 353n, 355n, 357n, 358n, 361n, 363n, 364n];
  let quietSince = 0;
  await drainPreview([{ latestSeq: () => 356n }, { latestSeq: () => {
    if (burst.length) quietSince = performance.now();
    return burst.shift() ?? 364n;
  } }], new AbortController().signal);
  expect(burst).toHaveLength(0);
  expect(performance.now() - quietSince).toBeGreaterThanOrEqual(100);
});
