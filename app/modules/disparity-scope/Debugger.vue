<!-- -------------------------------------------------
Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
This source code is licensed under the MIT license.
You may find the full license in project root directory.
--------------------------------------------------- -->
<!--
  Disparity-scope DEBUGGER: a pixel-COLUMN cross-reference stack — guide strip
  (row 1) over the two per-side correlation heatmaps (rows 2/3). The match kernel
  pads its heatmap back to the strip's dims, so rendering all three at the same
  CSS width aligns columns exactly. It only observes the
  app's session; views are `:projectable="false"`.
-->
<script setup lang="ts">
import { computed } from "vue";
import { THEME } from "@lib/camera-config";
import { useSession, usePipeView, type FrameFeed } from "@lib/orchestrator/client";
import { nodeId } from "@lib/orchestrator/graph-contract";
import { disparity } from "./contract";
import StreamView from "@src/components/StreamView.vue";

// Observes the app's session.
const session = useSession(disparity, "disparity-scope");
const { state, telemetry } = session;

// Kept free while a strip is empty: the center tile's shape, widened as the strip is.
const aspectRatio = computed(() => {
  const { width, height } = telemetry.size;
  const { expand_x, expand_y } = state.tuning;
  return width && height ? (width * expand_x) / (height * expand_y) : 4;
});
// Row 1: the guide-strip slice pipe.
const frameStrip = usePipeView(() =>
  state.serials?.C ? nodeId.slice(state.serials.C, "scope-strip") : null,
);
// Rows 2–3: the two per-side correlation heatmaps (haystack-aligned columns).
const frameMatchLeft = session.view("match_left");
const frameMatchRight = session.view("match_right");

/** Pictures as narrow as this fill the window better with the guide large and the matches beside it. */
const STRIP = 2.2;
const stacked = computed(() => aspectOf(frameStrip.value) >= STRIP);
function aspectOf(feed: FrameFeed | null | undefined) {
  const [height, width] = feed?.shape ?? [];
  return width && height ? width / height : aspectRatio.value;
}
/** The largest that its cell holds under its caption. */
function sizeOf(feed: FrameFeed | null | undefined) {
  const aspect = aspectOf(feed);
  const size = `min(100cqi, ${aspect} * (100cqb - var(--h-caption)))`;
  return { width: size, height: `calc(${size} / ${aspect})` };
}
</script>

<template>
  <div class="debugger" :class="{ stacked }">
    <div class="cell">
      <StreamView
        title="Template Match Guide Strip"
        :feed="frameStrip"
        :projectable="false"
        v-bind="sizeOf(frameStrip)"
      >
        <template v-if="frameStrip">
          <rect
            v-if="telemetry.match_center"
            v-bind="{ x: telemetry.match_center.rect.x, y: telemetry.match_center.rect.y, width: telemetry.match_center.rect.width, height: telemetry.match_center.rect.height }"
            :fill="THEME.C"
            opacity="0.2"
          />
          <rect
            v-if="telemetry.match_left"
            v-bind="{ x: telemetry.match_left.rect.x - 2, y: telemetry.match_left.rect.y - 2, width: telemetry.match_left.rect.width + 4, height: telemetry.match_left.rect.height + 4 }"
            fill="none"
            :stroke="THEME.L"
            stroke-width="2"
            opacity="0.4"
          />
          <rect
            v-if="telemetry.match_right"
            v-bind="{ x: telemetry.match_right.rect.x - 2, y: telemetry.match_right.rect.y - 2, width: telemetry.match_right.rect.width + 4, height: telemetry.match_right.rect.height + 4 }"
            fill="none"
            :stroke="THEME.R"
            stroke-width="2"
            opacity="0.4"
          />
        </template>
      </StreamView>
    </div>
    <div class="cell">
      <StreamView
        title="Left Match (red = match)"
        :feed="frameMatchLeft"
        :stages="{ colormap: 'blue-red' }"
        :projectable="false"
        v-bind="sizeOf(frameMatchLeft)"
      />
    </div>
    <div class="cell">
      <StreamView
        title="Right Match (red = match)"
        :feed="frameMatchRight"
        :stages="{ colormap: 'blue-red' }"
        :projectable="false"
        v-bind="sizeOf(frameMatchRight)"
      />
    </div>
  </div>
</template>

<style scoped>
.debugger { box-sizing: border-box; block-size: 100%; display: grid; grid-template: repeat(2, minmax(0, 1fr)) / minmax(0, 2fr) minmax(0, 1fr); gap: var(--sp-8); padding: var(--sp-8); }
.debugger:not(.stacked) > :first-child { grid-row: span 2; }
/* Three of one height, their columns aligned. */
.stacked { grid-template: repeat(3, minmax(0, 1fr)) / minmax(0, 1fr); }
.cell { container-type: size; }
</style>
