<script setup lang="ts">
import { computed } from "vue";
import type { FramePayload } from "@lib/orchestrator/protocol";
import { payloadToMat } from "@lib/orchestrator/client";
import { isEmpty } from "@lib/util";
import { ROLE, THEME } from "@lib/camera-config";
import { metaLine } from "../meta-line";
import FrameView from "@src/components/FrameView.vue";

const props = defineProps<{
  name: string;
  image: FramePayload | Empty;
  meta?: unknown;
}>();

const EYES: Record<string, "L" | "C" | "R"> = { left: "L", center: "C", right: "R" };
const image = computed(() =>
  isEmpty(props.image) ? props.image : payloadToMat(props.image),
);
const line = computed(() => metaLine(props.meta, isEmpty(props.image) ? null : props.image));
</script>

<template>
  <div class="tile">
    <div class="picture">
      <!-- FrameView sizes its canvas to its box only when it is given both sizes. -->
      <FrameView
        v-if="!isEmpty(image)"
        :title="EYES[name] ? ROLE[EYES[name]] : name"
        :mat="image"
        :theme="EYES[name] && THEME[EYES[name]]"
        flush
        width="100%"
        height="100%"
      />
    </div>
    <span class="line" >{{ line }}</span>
  </div>
</template>

<style scoped lang="scss">
// The picture's box, and above it the title that FrameView hangs there.
.tile { display: grid; grid-template: var(--h-caption) auto auto / minmax(0, 1fr); }
.line { grid-row: 3; margin-block-start: var(--sp-2); overflow: hidden; color: var(--text-muted); font-size: var(--fs-label); line-height: var(--h-table-row); font-variant-numeric: tabular-nums; text-overflow: ellipsis; white-space: nowrap; }
.picture {
  grid-row: 2;
  position: relative;
  min-inline-size: 0;
  aspect-ratio: 4 / 3;

  // Beat the GLOBAL `.container canvas { width: 100%; height: auto }`
  // (index.css) without `!important`, so FrameView's own inline px sizing still
  // wins: the canvas fits its box and keeps its aspect.
  :deep(.container canvas) {
    width: auto;
    height: auto;
    max-width: 100%;
    max-height: 100%;
    object-fit: contain;
    margin: 0;
  }
}
</style>
