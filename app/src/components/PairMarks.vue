<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<!-- What holds between the two foveas, in the caption between theirs: whether the frames are taken in
     pairs, and whether an edit of one camera sets both. -->
<script setup lang="ts">
import { computed } from "vue";
import type { Status } from "@src/ui/status";
import StateGlyph from "./StateGlyph.vue";
import { linkedTitle, useCameraValues } from "./camera-values";

const props = defineProps<{
  /** Either fovea camera. */
  serial?: string | null;
  /** Where the app can sync them. */
  sync?: { state: Status; title: string };
}>();
const values = useCameraValues(() => props.serial);
const linked = computed(() => linkedTitle(values.value));
</script>

<template>
  <span class="pair-marks">
    <span v-if="sync" class="sync" :title="sync.title">Sync<StateGlyph :state="sync.state" :title="sync.title" /></span>
    <StateGlyph v-if="linked" state="idle" icon="link" :title="linked" />
  </span>
</template>

<style scoped>
.pair-marks, .sync { flex: none; display: inline-flex; align-items: center; gap: var(--sp-4); }
.pair-marks { gap: var(--sp-8); margin-inline-start: var(--sp-8); color: var(--text-muted); font-size: var(--fs-label); }
</style>
