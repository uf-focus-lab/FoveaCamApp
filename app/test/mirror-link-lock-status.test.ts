// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { describe, expect, it, vi } from "vitest";
import { createSSRApp, h } from "vue";
import { renderToString } from "vue/server-renderer";
import { DEFAULT_SCAN_PROFILE } from "@modules/mirror-link/contract";
import { LOCK_GLYPH, lockTitle, type LockFeedback, type LockStatus } from "@modules/mirror-link/optical-lock";
import ZigzagControls from "@modules/mirror-link/ZigzagControls.vue";

vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });

const state = { ...DEFAULT_SCAN_PROFILE, scan_mode: "zigzag" as const, zigzag_rows: 256, zigzag_batch_rows: 4,
  zigzag_row_duration_us: 5120, zigzag_row_blank_us: 2464, zigzag_flyback_blank_us: 30_336 };
const HINT = "One LED, half on, half off · whole blinks per 7.584 ms row and per 1971.840 ms frame";
const timing = { strideUs: 7584, periodUs: 1_971_840 };
const feedback = (patch: Partial<LockFeedback>): LockFeedback => ({
  status: "Searching", offsetUs: 30, driftUs: 0, cost: -2, best: -2.4, fault: null,
  frames: 200, lit: 200, spacingMs: 60.7, matched: 1, ...patch,
});
const statuses = Object.keys(LOCK_GLYPH) as LockStatus[];

/** The lock's glyph slot (null while it is hidden), label and tooltip as drawn. */
async function drawn(props: { locked: boolean; feedback: LockFeedback | null }) {
  const html = await renderToString(createSSRApp({ render: () => h(ZigzagControls, { state, ...props }) }));
  const slot = /<span class="(state-glyph[^"]*lock-glyph[^"]*)"[^>]*title="([^"]*)"/.exec(html);
  return {
    glyph: slot![1]!.includes("hidden") ? null : /warning|fault/.exec(slot![1]!)![0],
    title: slot![2], label: /<span class="lock-label"[^>]*>([^<]*)</.exec(html)![1],
  };
}

describe("optical lock status", () => {
  it.each(statuses)("%s: a glyph where it is degraded or stopped, its slot reserved, and a tooltip of its own", async status => {
    const { glyph, title, label } = await drawn({ locked: true, feedback: feedback({ status }) });
    expect(glyph).toBe({ "Searching": null, "Tracking": null, "No signal": "warning", "Out of range": "warning",
      "Check timing": "fault", "Unavailable": "fault", "Refused": "fault" }[status]);
    expect(label).toBe(status);
    expect(title).toBeTruthy();
    expect(title).not.toBe(status);
    if (LOCK_GLYPH[status] === "fault") expect(title).toContain(" · ");
  });

  it("keeps the slot empty while off or armed, and says what the emitter must show", async () => {
    for (const locked of [false, true]) {
      const { glyph, title } = await drawn({ locked, feedback: null });
      expect(glyph).toBeNull();
      expect(title).toContain(HINT);
    }
  });

  it("gives every fault a cause and a remedy, on one line", () => {
    for (const status of ["No signal", "Out of range"] as const)
      for (const fault of ["dark", "clipped", "small", "flat"] as const) {
        const title = lockTitle(feedback({ status, cost: null, fault }), timing);
        expect(title).toContain(" · ");
        expect(title).not.toContain("\n");
      }
    expect(lockTitle(feedback({ fault: "flat" }), timing)).toContain(HINT);
    expect(lockTitle(feedback({ status: "Out of range" }), timing)).toContain(HINT);
    expect(lockTitle(feedback({ matched: .4 }), timing)).toContain("raise the rows per exposure");
  });

  it("reads alignment in percent, never as a cost", () => {
    expect(lockTitle(feedback({ status: "Tracking" }), timing)).toBe("Rows 86% aligned, +30 µs from the dial");
    expect(lockTitle(feedback({}), timing)).toContain("rows 86% aligned, best 91%");
  });
});
