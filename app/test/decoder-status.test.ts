// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { describe, expect, it } from "vitest";
import type { RingReadout } from "@lib/ring-code";
import { decoderEmptyCaption } from "@modules/mirror-link/decoder-status";

const noRing: RingReadout = { ok: false, reason: "no ring", circle: null };

describe("decoder matrix empty state", () => {
  it("distinguishes an annular failure from idle and a scan awaiting its first frame", () => {
    expect(decoderEmptyCaption(false, noRing)).toBe("Scan is idle");
    expect(decoderEmptyCaption(true, null)).toBe("Waiting for frame");
    expect(decoderEmptyCaption(true, null, true)).toBe("No decoded grid");
    expect(decoderEmptyCaption(true, noRing)).toBe("no ring");
  });

  it("uses the linear grid diagnosis ahead of the ring decoder status", () => {
    const grid = { rows: [], quality: 0, status: "unresolved" as const };
    expect(decoderEmptyCaption(true, { ...noRing, grid: { ...grid, reason: "no chip contrast" } }))
      .toBe("no chip contrast");
    expect(decoderEmptyCaption(true, { ...noRing, grid })).toBe("Grid unavailable");
  });
});
