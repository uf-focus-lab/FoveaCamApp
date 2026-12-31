<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<!-- The exposure and gain in force, in the caption of a camera's tile. A value that has no room leaves
     whole, the gain first; a press opens the tile's menu.
     spec: docs/spec/application/camera-controls.md#caption -->
<script setup lang="ts">
import { computed } from "vue";
import { captionValues, useCameraValues } from "./camera-values";

const props = defineProps<{ serial: string }>();
const values = useCameraValues(() => props.serial);
const shown = computed(() => captionValues(values.value));
</script>

<template>
  <button v-if="shown.texts.length" type="button" class="camera-readout" tabindex="-1" :title="`${shown.title}\nClick to set`">
    <span v-for="text in shown.texts" :key="text">{{ text }}</span>
  </button>
</template>

<style scoped>
.camera-readout {
  flex: 0 1000000000000 auto;
  min-inline-size: 0;
  block-size: var(--h-caption);
  overflow: hidden;
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  text-align: end;
  margin: 0 0 0 calc(-1 * var(--sp-4)); /* its own first line holds the gap, which leaves with it */
  padding: 0;
  border: 0;
  background: none;
  color: var(--text-muted);
  font: inherit;
  font-size: var(--fs-label);
  line-height: var(--h-caption);
  font-variant-numeric: tabular-nums;
  cursor: pointer;
  pointer-events: none;
}
/* Holds the first line, so that a value wider than the room wraps out of sight. */
.camera-readout::before { content: ""; inline-size: var(--sp-4); block-size: var(--h-caption); }
/* Pressed on its text only, not on the room beside it. */
.camera-readout > span { flex: none; pointer-events: auto; }
/* No change of a value moves what stands beside it. */
.camera-readout > span:first-of-type { min-inline-size: 8ch; }
.camera-readout > span + span::before { content: "·"; margin-inline: var(--sp-4); }
.camera-readout:hover { color: var(--text); }
</style>
