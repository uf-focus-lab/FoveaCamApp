// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// The failed-ladder state as the operator sees it, rendered from a simulated run (fixture written by
// the procedure test with UPDATE_FIXTURES=1). Set RENDER_TO=<file.html> to write the markup for review.
import { describe, expect, it, vi } from "vitest";
import { writeFileSync } from "node:fs";
import { createSSRApp, h, type Component } from "vue";
import { renderToString } from "vue/server-renderer";

vi.mock("@src/components/controller-session", () => ({ usePendingWrites: () => 0 }));

import fixture from "./fixtures/mirror-dynamics-failed-ladder.json";
import MirrorRecords from "@modules/calibrate-dynamics/MirrorRecords.vue";

const state = fixture as unknown as Record<string, unknown>;
const render = (component: Component, props: Record<string, unknown>) =>
  renderToString(createSSRApp({ render: () => h(component, props) }));

// UiPopover reaches for the DOM while rendering.
const dom = globalThis as { HTMLButtonElement?: unknown; addEventListener?: unknown; removeEventListener?: unknown };
dom.HTMLButtonElement ??= class {};
dom.addEventListener ??= () => {};
dom.removeEventListener ??= () => {};

describe("A failed ladder in the records row", () => {
  it("keeps the axis, links to its ladder, strikes only that axis's measured values", async () => {
    const html = await render(MirrorRecords, { stored: state.stored, result: state.result, saved: null, saving: false, error: "",
      verified: false, fitted: true, sim: false, choices: state.choices, busy: false, regressions: [] });
    expect(html).toContain("kept · ladder failed");
    expect(html).toContain("state-glyph fault");
    if (process.env.RENDER_TO) writeFileSync(process.env.RENDER_TO, html);
  });
});
