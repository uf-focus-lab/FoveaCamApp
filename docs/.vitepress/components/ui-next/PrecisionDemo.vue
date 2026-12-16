<script setup lang="ts">
import { ref } from 'vue';
import UiDial from '../../../../app/src/ui/UiDial.vue';
import UiNumberField from '../../../../app/src/ui/UiNumberField.vue';
import UiSlider from './UiSlider.vue';
import TimingEditor from './TimingEditor.vue';

const frequency = ref(24);
const phase = ref(.785);
const direction = ref(30);
const frequencySpec = { label: 'Frequency', unit: 'Hz', min: 1, max: 100, digits: 2, step: .1 };
const phaseSpec = { title: 'Phase', min: 0, max: 2 * Math.PI, digits: 3, step: .01, neutral: 0 };
const directionSpec = { title: 'Direction', min: -180, max: 180, digits: 1, step: 1, neutral: 0 };
</script>

<template>
  <div class="precision-demo">
    <div class="titlebar">
      <h2>Scan controls</h2>
    </div>
    <div class="controls">
      <section class="frequency" aria-label="Frequency controls">
        <UiNumberField v-model="frequency" v-bind="frequencySpec" />
        <UiSlider v-model="frequency" v-bind="frequencySpec" :neutral="50"
          title="Backspace, Delete, or right-click to reset to 50 Hz" />
      </section>
      <section class="dial-group" aria-label="Phase controls">
        <UiDial v-model="phase" kind="phase" v-bind="phaseSpec" />
      </section>
      <section class="dial-group" aria-label="Direction controls">
        <UiDial v-model="direction" kind="direction"
          v-bind="directionSpec" annotations="right" swappable-unit />
      </section>
    </div>
    <div class="schedule"><TimingEditor /></div>
  </div>
</template>

<style scoped>
.precision-demo {
  container-type: inline-size;
  min-width: 0;
  color: var(--ui-text);
}
.titlebar {
  display: flex;
  align-items: center;
  min-height: 34px;
  padding-inline: 12px;
  border-bottom: 1px solid var(--ui-border);
}
.titlebar h2 {
  margin: 0;
  border: none;
  padding: 0;
  font-size: 12px;
  font-weight: 600;
  letter-spacing: normal;
}
.controls { display: flex; flex-wrap: wrap; }
.controls section {
  min-width: 0;
  display: grid;
  align-content: center;
  gap: 8px;
  padding: 8px 10px;
}
.controls section + section { border-inline-start: 1px solid var(--ui-divider); }
.dial-group { --ui-dial-size: 63px; }
:global(.ui-next[data-density="standard"]) .dial-group { --ui-dial-size: 69px; }
.controls .frequency { grid-template-columns: 185px; grid-template-rows: auto auto; gap: var(--ui-row-gap); }
.frequency .number { max-width: 110px; }
.frequency .ui-slider { grid-row: 1; }
.schedule { padding: 12px; border-top: 1px solid var(--ui-border); }
@container (max-width: 580px) {
  .controls .frequency + section { border-inline-start: 0; }
  .controls .frequency {
    flex: 0 1 100%;
    grid-template-columns: minmax(0, 1fr) 88px;
    grid-template-rows: auto;
    align-items: center;
    gap: 10px;
    border-bottom: 1px solid var(--ui-divider);
  }
  .frequency .ui-slider { grid-column: 1; }
  .frequency .number { grid-area: 1 / 2; }
}
</style>
