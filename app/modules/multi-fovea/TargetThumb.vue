<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed } from "vue";
import type { Rect } from "core/Geometry";
import type { FrameFeed } from "@lib/orchestrator/client";
import FrameView from "@src/components/FrameView.vue";
import { thumbCrop } from "./rolling-view";

const props = defineProps<{ feed?: FrameFeed | null; box: Rect | null }>();
const crop = computed(() => {
  if (!props.feed || !props.box) return null;
  const [height, width] = props.feed.shape;
  return thumbCrop(props.box, { width, height });
});
</script>
<template>
  <FrameView v-if="feed && crop" class="thumb" :feed="feed" :stages="{ crop }" :fullscreen="false" :overlay="false" />
  <div v-else class="thumb" />
</template>
<style scoped>
.thumb { position: absolute; inset: 0; margin: 0 !important; background: var(--bg-canvas);
  pointer-events: none; overflow: hidden; }
</style>
