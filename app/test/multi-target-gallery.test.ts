// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { afterEach, expect, it, vi } from "vitest";
import { effectScope, ref } from "vue";
import { useGallery, useGalleryView, type GalleryTarget } from "@modules/multi-fovea/gallery";

afterEach(() => vi.unstubAllGlobals());

it("keeps the gallery and editor on the same target across selection, reorder and tour exit", async () => {
  const rows = ref<GalleryTarget[]>([
    { id: "a", number: 1, label: "Spot", color: "cyan", eyes: "L", enabled: true },
    { id: "b", number: 2, label: "Strip", color: "amber", eyes: "stereo", enabled: true },
  ]);
  const selected = ref("a");
  const editor = effectScope(), gallery = effectScope();
  const close = vi.fn();
  const openDebugWindow = vi.fn();
  vi.stubGlobal("window", { close, foveaBridge: { openDebugWindow } });
  vi.stubGlobal("location", { search: "?win=multi-fovea-1" });
  try {
    const app = editor.run(() => useGallery(() => rows.value, () => selected.value, id => selected.value = id))!;
    app.open();
    expect(openDebugWindow).toHaveBeenCalledWith("multi-fovea", "gallery");
    vi.stubGlobal("location", { search: "?owner=multi-fovea-1&win=debug-2" });
    const { view, select } = gallery.run(useGalleryView)!;
    await vi.waitFor(() => expect(view.value.selected).toBe("a"));
    rows.value[1].hovered = true;
    await vi.waitFor(() => expect(view.value.rows[1].hovered).toBe(true));
    expect(view.value.selected).toBe("a");
    rows.value[1].hovered = false;
    select("b");
    await vi.waitFor(() => expect(selected.value).toBe("b"));
    rows.value.reverse();
    rows.value[0].eyes = "R";
    rows.value[0].pending = true;
    selected.value = "a";
    await vi.waitFor(() => expect(view.value).toEqual({ selected: "a", rows: rows.value }));
    editor.stop();
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
  } finally {
    editor.stop();
    gallery.stop();
  }
});
