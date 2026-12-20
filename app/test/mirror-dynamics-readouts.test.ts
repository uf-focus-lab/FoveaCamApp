// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { describe, expect, it, vi } from "vitest";
import type { Mat } from "core/Vision";
import { PATTERN_DUTY_TOLERANCE_PP, PATTERN_HZ_TOLERANCE, type PatternView } from "@modules/calibrate-dynamics/procedure";
import { patternReadouts } from "@modules/calibrate-dynamics/pattern-readouts";

vi.mock("@lib/orchestrator/client", () => ({ payloadToMat: () => null }));
const { stretched, rateDash } = await import("@modules/calibrate-dynamics/step-frame");

const view = (over: Partial<PatternView>) => ({ verdict: "ok", measuredHz: 1000, smearHz: 1000, dutyPct: 1, dutyAtMost: false, ...over }) as PatternView;

describe("Pattern readout checks", () => {
  it("marks an indecisive duty bound unknown, a decisive one ok", () => {
    expect(patternReadouts(view({ dutyPct: 1 + PATTERN_DUTY_TOLERANCE_PP + 3, dutyAtMost: true }), 1000, 1).duty.mark).toBe("unknown");
    expect(patternReadouts(view({ dutyPct: 1.2, dutyAtMost: true }), 1000, 1).duty.mark).toBe("ok");
  });

  it("marks long dots and LED level failures as faults, a measured duty in tolerance ok", () => {
    expect(patternReadouts(view({ dutyPct: 9, verdict: "long-dots" }), 1000, 1).duty.mark).toBe("fault");
    expect(patternReadouts(view({ verdict: "too-dim" }), 1000, 1).duty.mark).toBe("fault");
    expect(patternReadouts(view({ dutyPct: 1.1 }), 1000, 1).duty.mark).toBe("ok");
    expect(patternReadouts(null, 1000, 1).duty.mark).toBeNull();
  });

  it("gives the pulse clock and the dot pitch the same pass or fail marks", () => {
    const off = 1000 * (1 + 2 * PATTERN_HZ_TOLERANCE);
    const shown = patternReadouts(view({ measuredHz: off, smearHz: 1000 }), 1000, 1);
    expect(shown.clock.mark).toBe("fault");
    expect(shown.pitch.mark).toBe("ok");
    const unread = patternReadouts(view({ measuredHz: null, smearHz: null, verdict: "no-pitch" }), 1000, 1);
    expect(unread.clock.mark).toBeNull();
    expect(unread.pitch.mark).toBe("fault");
  });
});

describe("Picture stretch", () => {
  const mat = (values: number[]) => Object.assign(Uint8Array.from(values), { shape: [1, values.length], channels: 1 }) as unknown as Mat<Uint8Array>;

  it("maps the median to black and the faint light to white, leaving the source untouched", () => {
    const source = mat([...Array(900).fill(3), ...Array(100).fill(25)]);
    const out = stretched(source)!;
    expect(out).not.toBe(source);
    expect(out[0]).toBe(0);
    expect(out[999]).toBe(255);
    expect(source[999]).toBe(25);
    expect(out.shape).toEqual(source.shape);
    expect(out.channels).toBe(1);
  });

  it("keeps a flat picture flat and passes null through", () => {
    expect([...stretched(mat([7, 7, 7, 7]))!]).toEqual([0, 0, 0, 0]);
    expect(stretched(null)).toBeNull();
  });

  it("draws each verification rate with its own dash", () => {
    expect(new Set([0, 1, 2].map(rateDash)).size).toBe(3);
  });
});
