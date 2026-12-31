// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { describe, expect, it, vi } from "vitest";
import { createSSRApp, h } from "vue";
import { renderToString } from "vue/server-renderer";
import { DEFAULT_SCAN_PROFILE } from "@modules/mirror-link/contract";
import { lockGlyph, lockTitle, type LockFeedback, type LockStatus } from "@modules/mirror-link/optical-lock";
import ZigzagControls from "@modules/mirror-link/ZigzagControls.vue";

vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });

const state = { ...DEFAULT_SCAN_PROFILE, scan_mode: "zigzag" as const, zigzag_rows: 256, zigzag_batch_rows: 4,
  zigzag_row_duration_us: 5120, zigzag_row_blank_us: 2464, zigzag_flyback_blank_us: 30_336 };
const HINT = "One LED, half on, half off · whole blinks per 7.584 ms row and per 1971.840 ms frame";
const timing = { strideUs: 7584, periodUs: 1_971_840 };
const feedback = (patch: Partial<LockFeedback>): LockFeedback => ({
  status: "Searching", offsetUs: 30, misaligned: .14, fault: null,
  frames: 200, lit: 200, spacingMs: 60.7, matched: 1, ...patch,
});
const glyphs: Record<LockStatus, "warning" | "fault" | null> = {
  "Searching": null, "Tracking": null, "Unreadable": "warning", "Out of range": "warning",
  "Check timing": "fault", "Unavailable": "fault", "Refused": "fault",
};
const statuses = Object.keys(glyphs) as LockStatus[];

/** The lock's glyph slot (null while it is hidden), label and tooltip as drawn. */
async function drawn(props: { locked: boolean; feedback: LockFeedback | null }) {
  const html = await renderToString(createSSRApp({ render: () => h(ZigzagControls, { state, ...props }) }));
  const slot = /<span class="(state-glyph[^"]*lock-glyph[^"]*)"[^>]*title="([^"]*)"/.exec(html);
  return {
    glyph: slot![1]!.includes("hidden") ? null : /warning|fault/.exec(slot![1]!)![0],
    title: slot![2], label: /class="[^"]*\block\b[^"]*"[^>]*>\s*<span class="ui-row-label"[^>]*>(?:<span[^>]*>)*([^<]*)</.exec(html)![1],
  };
}

describe("optical lock status", () => {
  it.each(statuses)("%s: a glyph where it is degraded or stopped, its slot reserved, and a tooltip of its own", async status => {
    const { glyph, title, label } = await drawn({ locked: true, feedback: feedback({ status }) });
    expect(glyph).toBe(glyphs[status]);
    expect(label).toBe(status);
    expect(title).toBeTruthy();
    expect(title).not.toBe(status);
    if (glyphs[status] === "fault") expect(title).toContain(" · ");
  });

  it("keeps the slot empty while off or armed, and says what the emitter must show", async () => {
    for (const locked of [false, true]) {
      const { glyph, title } = await drawn({ locked, feedback: null });
      expect(glyph).toBeNull();
      expect(title).toContain(HINT);
    }
  });

  it("gives every fault a cause and a remedy, on one line", () => {
    for (const status of ["Unreadable", "Out of range"] as const)
      for (const fault of ["dark", "room", "saturated", "clipped", "small", "uneven"] as const) {
        const title = lockTitle(feedback({ status, misaligned: null, fault }), timing);
        expect(title).toContain(" · ");
        expect(title).not.toContain("\n");
      }
    expect(lockTitle(feedback({ fault: "saturated" }), timing)).toContain("lower the scan gain");
    expect(lockTitle(feedback({ status: "Out of range" }), timing)).toContain(HINT);
    expect(lockTitle(feedback({ matched: .4 }), timing)).toContain("raise the rows per exposure");
  });

  it("warns while it searches only where its tooltip asks for a fix", async () => {
    const misfit = await drawn({ locked: true, feedback: feedback({ matched: .89 }) });
    expect(misfit).toMatchObject({ glyph: "warning", label: "Searching" });
    expect(misfit.title).toContain("raise the rows per exposure");
    for (const patch of [{ matched: .9 }, { matched: null }, { frames: 0, matched: null }])
      expect((await drawn({ locked: true, feedback: feedback(patch) })).glyph).toBeNull();
    expect(lockGlyph(feedback({ status: "Refused", matched: .4 }))).toBe("fault");
  });

  it("asks for more light only where there is none", () => {
    const title = (fault: LockFeedback["fault"]) => lockTitle(feedback({ status: "Unreadable", misaligned: null, fault }), timing);
    expect(title("dark")).toContain("raise the scan gain");
    expect(title("room")).toMatch(/darken the room or lower the scan gain/);
    for (const fault of ["room", "saturated", "clipped", "small", "uneven"] as const) expect(title(fault)).not.toContain("raise the scan gain");
  });

  it("reads alignment in percent", () => {
    expect(lockTitle(feedback({ status: "Tracking" }), timing)).toBe("Rows 86% aligned (66 µs off), +30 µs from the dial");
    expect(lockTitle(feedback({}), timing)).toContain("rows 86% aligned (66 µs off)");
  });
});
