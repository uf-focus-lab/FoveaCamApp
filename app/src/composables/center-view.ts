// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The center tile of the stereo apps: a part of the wide view, or the two foveas
// mixed or matched. Only the pipes of the selected view are read.
// spec: docs/spec/orchestration/frame-surface.md#stages
import { computed, ref, watch } from "vue";
import { anaglyphEyeLabel, DEFAULT_ANAGLYPH_STYLE, type AnaglyphStyle } from "../../../docs/schema/anaglyph";
import { useConfigRef } from "@lib/config";
import { ROLE } from "@lib/camera-config";
import { DISPARITY_RANGE } from "@lib/vergence/disparity-window";
import { usePipeView, type FrameFeed } from "@lib/orchestrator/client";
import type { Stages } from "@lib/surface/stages";

export type CenterView = "sliced" | "disparity" | "anaglyph" | "sgbm";
/** `name`: the camera that the tile's menu sets, and the view. */
export interface CenterPicture { name?: string; feed: FrameFeed | null; other?: FrameFeed | null; stages?: Stages }

export function useCenterView(view: () => CenterView, pictures: {
  sliced: () => CenterPicture;
  left: () => FrameFeed | null;
  right: () => FrameFeed | null;
  /** The disparity pipe of `left` against `right`. */
  disparity: string;
}) {
  const style = ref<AnaglyphStyle>(DEFAULT_ANAGLYPH_STYLE);
  void useConfigRef("anaglyph_style").then((configured) =>
    watch(configured, (v) => (style.value = v ?? DEFAULT_ANAGLYPH_STYLE), { immediate: true }));

  const disparity = usePipeView(() => (view() === "sgbm" ? pictures.disparity : null));
  const picture = computed<CenterPicture>(() => {
    switch (view()) {
      case "disparity":
        return { name: `${ROLE.L} · Disparity`, feed: pictures.left(), other: pictures.right(), stages: { mix: { mode: "difference" } } };
      case "anaglyph":
        return { name: `${ROLE.L} · Anaglyph`, feed: pictures.left(), other: pictures.right(), stages: { mix: { mode: "anaglyph", style: style.value } } };
      case "sgbm":
        return { name: "SGBM", feed: disparity.value, stages: { range: DISPARITY_RANGE, colormap: "turbo" } };
      default:
        return { name: `${ROLE.C} · Sliced`, ...pictures.sliced() };
    }
  });
  const options = computed(() => [
    { value: "sliced", label: "Sliced", title: "Wide angle, sliced" },
    { value: "disparity", label: "Disparity", title: "Difference of left and right" },
    { value: "anaglyph", label: "Anaglyph", title: `Anaglyph (${anaglyphEyeLabel(style.value)})` },
    { value: "sgbm", label: "SGBM", title: "Disparity by block matching" },
  ] as const);
  return { picture, options };
}
