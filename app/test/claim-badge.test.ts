// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { createSSRApp, h, nextTick, reactive } from "vue";
import { renderToString } from "vue/server-renderer";
import { expect, it, vi } from "vitest";
import ClaimBadge from "@src/components/ClaimBadge.vue";
import { all, mount } from "./helpers/render-tree";
import { claimsOn } from "@src/composables/claims";

const session = (claims?: Record<string, string>) => ({ status: reactive({ error: null, progress: null, claims }), takeOver: vi.fn(async () => {}) });
const html = (claims?: Record<string, string>) => renderToString(createSSRApp(() =>
  h(ClaimBadge, { session: session(claims), paths: ["tile.w", "tile.h"] }, { default: ({ claimed }: { claimed: boolean }) => h("input", { disabled: claimed }) })));

it("disables its control and names the peer while one of its paths is claimed", async () => {
  expect(await html({ "tile.h": "strip-1" })).toMatch(/<input disabled>.*title="Controlled by strip-1 · click to take over"/s);
  for (const free of [undefined, {}, { "gains.kp": "strip-1" }]) {
    const shown = await html(free);
    expect(shown).toContain("<input>");
    expect(shown).not.toContain("Controlled by");
  }
});

it("takes over only what is claimed, whoever holds it", () => {
  expect(claimsOn(session({ a: "strip-1", b: "Agent", d: "strip-1" }), ["a", "b", "c", "d"]))
    .toEqual({ paths: ["a", "b", "d"], title: "Controlled by strip-1, Agent" });
});

it("leaves a freed control alone for 300 ms, and gives it the focus when the keyboard took over", async () => {
  vi.useFakeTimers();
  try {
    for (const [detail, focused] of [[1, 0], [0, 1]]) {
      const it = session({ "tile.w": "strip-1" }), focus = vi.fn();
      const tree = await mount(ClaimBadge, () => ({ session: it, paths: ["tile.w", "tile.h"] }), { default: () => h("input") });
      const root = tree.find(({ props }) => String(props.class).includes("claimable"))!, freed = () => String(root.props.class).includes("freed");
      root.querySelector = () => ({ focus });
      tree.find(({ tag }) => tag === "button")!.props.onClick({ detail, preventDefault() {}, stopPropagation() {} });
      expect(it.takeOver).toHaveBeenCalledExactlyOnceWith(["tile.w"]);
      expect(freed()).toBe(false);
      it.status.claims = {};
      await nextTick();
      await nextTick();
      expect(all(root).some(({ tag }) => tag === "button")).toBe(false);
      expect([freed(), focus.mock.calls.length]).toEqual([true, focused]);
      vi.advanceTimersByTime(300);
      await nextTick();
      expect(freed()).toBe(false);
    }
  } finally {
    vi.useRealTimers();
  }
});
