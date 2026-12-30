<script setup lang="ts">
import { computed } from "vue";
import type { FramePayload } from "@lib/orchestrator/protocol";
import { payloadToMat } from "@lib/orchestrator/client";
import { isEmpty } from "@lib/util";
import FrameView from "@src/components/FrameView.vue";

const props = defineProps<{
  name: string;
  image: FramePayload | Empty;
}>();

const image = computed(() =>
  isEmpty(props.image) ? props.image : payloadToMat(props.image),
);
</script>

<template>
  <!-- FrameView sizes its canvas to its box only when it is given both sizes. -->
  <div class="tile">
    <div class="picture">
      <FrameView
        v-if="!isEmpty(image)"
        :title="name"
        :mat="image"
        flush
        width="100%"
        height="100%"
      />
    </div>
  </div>
</template>

<style scoped lang="scss">
// The picture's box, and above it the title that FrameView hangs there.
.tile { display: grid; grid-template-rows: var(--h-caption) auto; }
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
