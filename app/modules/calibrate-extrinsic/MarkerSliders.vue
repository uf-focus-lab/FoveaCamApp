<!-- The size of the drawn markers and how hard the mirrors follow them; `servo` in the slot. -->
<script setup lang="ts">
import { useAppConfig } from "@lib/config";
import RangeSlider from "@src/ui/RangeSlider.vue";

const config = await useAppConfig();
</script>

<template>
  <div class="marker-sliders ui-controls native-controls">
    <RangeSlider v-model="config.cal_marker_size_mm" label="Marker size" unit="mm" :digits="1" editable
      :min="10" :max="120" :neutral="60" :step="1" />
    <RangeSlider v-model="config.cal_marker_ratio" label="Center marker" unit="×" :digits="2" editable
      title="Size of the center marker, of the others" :min="0.2" :max="1.2" :neutral="1" :step="0.02" />
    <slot />
  </div>
</template>

<style scoped>
.marker-sliders { align-self: start; display: grid; gap: var(--sp-2); inline-size: 100%; max-inline-size: var(--w-slider); margin-block-start: var(--sp-8); }
</style>
