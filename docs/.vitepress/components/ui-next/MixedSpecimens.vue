<script setup>
import { ref } from 'vue'
import UiButton from '../../../../app/src/ui/UiButton.vue'
import UiNumberField from '../../../../app/src/ui/UiNumberField.vue'
import UiSegmented from '../../../../app/src/ui/UiSegmented.vue'
import UiSelect from './UiSelect.vue'
import UiSlider from './UiSlider.vue'

const formats = [
  { value: 'mono', label: 'Mono' },
  { value: 'rgb', label: 'RGB' },
]
const cameras = [
  { value: 'left', label: 'Left' },
  { value: 'right', label: 'Right' },
]
const exposure = { min: .05, max: 8, unit: 'ms', digits: 1, step: .1 }
const gain = { label: 'Gain', min: 0, max: 24, unit: 'dB', digits: 0, step: 1, neutral: 6 }
const inline = ref({ exposure: 2.4, format: 'mono', camera: 'left', gain: 6, preview: true })
const stacked = ref({ exposure: 2.4, format: 'rgb', camera: 'right', gain: 12, preview: false })
</script>

<template>
  <div class="mixed-specimen">
    <div class="mixed-group" role="group" aria-label="Inline control example">
      <span class="group-label">Inline</span>
      <div class="mixed-inline">
        <UiButton icon="camera" aria-label="Toggle inline preview" title="Preview" :pressed="inline.preview"
          @click="inline.preview = !inline.preview" />
        <UiNumberField v-model="inline.exposure" v-bind="exposure" label="Inline exposure" />
        <UiSelect v-model="inline.format" :options="formats" aria-label="Inline pixel format" />
        <UiSegmented v-model="inline.camera" :options="cameras" label="Inline camera" />
        <UiSlider v-model="inline.gain" v-bind="gain" label="Gain" tick-marks="major" />
      </div>
    </div>
    <div class="mixed-group" role="group" aria-label="Stacked control example">
      <span class="group-label">Stacked</span>
      <div class="mixed-stack">
        <span>Preview</span>
        <UiButton icon="camera" :pressed="stacked.preview" @click="stacked.preview = !stacked.preview">Preview</UiButton>
        <label for="mixed-exposure">Exposure</label>
        <UiNumberField id="mixed-exposure" v-model="stacked.exposure" v-bind="exposure" label="Exposure" />
        <label for="mixed-format">Pixel format</label>
        <UiSelect id="mixed-format" v-model="stacked.format" :options="formats" />
        <span>Camera</span>
        <UiSegmented v-model="stacked.camera" :options="cameras" label="Camera" />
        <span>Gain</span>
        <UiSlider v-model="stacked.gain" v-bind="gain" tick-marks="major" />
      </div>
    </div>
  </div>
</template>

<style scoped>
.mixed-specimen { display: grid; gap: var(--ui-row-gap); }
.mixed-group { display: grid; gap: 8px; }
.group-label { color: var(--ui-muted); }
.mixed-inline {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--ui-row-gap) 8px;
}
.mixed-inline .number { inline-size: 92px; }
.mixed-inline .ui-slider { inline-size: 105px; }
.mixed-stack {
  display: grid;
  grid-template-columns: max-content minmax(0, 160px);
  align-items: center;
  justify-items: start;
  gap: var(--ui-row-gap) 12px;
}
.mixed-stack .number, .mixed-stack .ui-slider {
  width: 100%;
}
</style>
