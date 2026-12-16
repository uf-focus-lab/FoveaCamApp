<script setup lang="ts">
import { ref } from 'vue';
import Chart from './Chart.vue';
import Plot from './Plot.vue';
import UiDial from '../../../../app/src/ui/UiDial.vue';
import UiNumberField from '../../../../app/src/ui/UiNumberField.vue';
import UiSlider from './UiSlider.vue';
import TimingEditor from './TimingEditor.vue';
import type { AngleUnit } from '../../../../app/src/ui/angle-units';
import type { ChartPoint } from './chart';

defineProps<{ variant: 'numeric' | 'sliders' | 'dials' | 'timing' }>();

const frequency = { label: 'Frequency', min: 1, max: 100, unit: 'Hz', digits: 2, step: 1 };
const gain = { label: 'Gain', min: 0, max: 24, unit: 'dB', digits: 0, step: 1 };
const exposure = { label: 'Exposure', min: .05, max: 8, unit: 'ms', digits: 2, step: .1 };
const phase = { label: 'Phase', min: 0, max: 2 * Math.PI, digits: 3, step: .01, neutral: 0 };
const direction = { label: 'Direction', min: -180, max: 180, digits: 1, step: 1, neutral: 0 };

const gainValue = ref(6);
const validationValue = ref(24);
const exposureValue = ref(2.4);
const angleValue = ref(90);
const angleUnit = ref('deg');
const countValue = ref(12);
const sliderValue = ref(8);
const frequencyValue = ref(24);
const offsetValue = ref(-2.5);
const ratioValue = ref(68);
const majorValue = ref(8);
const subdivisionValue = ref(40);
const fineGridValue = ref(24);
const baselineGain = ref(9);
const longLabelValue = ref(4.5);
const phaseValue = ref(6.2);
const directionValue = ref(30);
const directionUnit = ref<AngleUnit>('deg');
const bareDial = ref(0);
const titleOnlyDial = ref(30);
const inputOnlyDial = ref(-45);
const measured: ChartPoint[] = [[-2, -16], [-1, 11], [0, 36], [1, 20], [2, 49], [3, 21], [4, -9]];
const reference: ChartPoint[] = [[-2, 0], [4, 0]];
</script>

<template>
  <div class="specimens" :data-variant="variant">
    <template v-if="variant === 'numeric'">
      <section class="specimen">
        <label for="spec-gain">Gain</label>
        <UiNumberField id="spec-gain" v-model="gainValue" v-bind="gain" />
      </section>
      <section class="specimen">
        <label for="spec-count">Frame count</label>
        <UiNumberField id="spec-count" v-model="countValue" label="Frame count" :min="1" :max="60" :digits="0" :step="1" />
      </section>
      <section class="specimen">
        <label for="spec-angle">Angle</label>
        <UiNumberField id="spec-angle" v-model="angleValue" v-model:unit="angleUnit" variant="invisible"
          label="Angle" bounds-unit="deg" :min="-180" :max="180" :digits="3" :step="1" swappable-unit />
      </section>
      <section class="specimen">
        <label for="spec-validate">Range validation</label>
        <UiNumberField id="spec-validate" v-model="validationValue" v-bind="frequency" label="Frequency range validation" initial-draft="0.50" />
      </section>
      <section class="specimen">
        <label for="spec-exposure">Fine adjustment</label>
        <UiNumberField id="spec-exposure" v-model="exposureValue" v-bind="exposure" />
      </section>
      <section class="specimen">
        <label for="spec-readonly">Read-only</label>
        <UiNumberField id="spec-readonly" :model-value="24" v-bind="frequency" label="Measured frequency" readonly />
      </section>
      <section class="specimen">
        <label for="spec-fixed">Disabled</label>
        <UiNumberField id="spec-fixed" :model-value="24" v-bind="frequency" label="Unavailable frequency" disabled />
      </section>
    </template>
    <template v-else-if="variant === 'sliders'">
      <section class="specimen slider-specimen">
        <div class="label">Original slider</div>
        <UiSlider v-model="sliderValue" v-bind="gain" />
      </section>
      <section class="specimen slider-specimen">
        <div class="label">Fixed precision</div>
        <UiSlider v-model="frequencyValue" v-bind="frequency" :step=".1" />
      </section>
      <section class="specimen slider-specimen">
        <div class="label">Bipolar with reset</div>
        <UiSlider v-model="offsetValue" label="Offset" unit="°" :min="-5" :max="5" :step=".1" :digits="1" :neutral="0" />
      </section>
      <section class="specimen slider-specimen">
        <div class="label">Detent snapping</div>
        <UiSlider v-model="ratioValue" label="Cycle split" unit="%" :min="0" :max="100" :step=".1" :digits="1"
          :detents="[25, 50, 75]" title="Drag near 25%, 50%, or 75% to snap" />
      </section>
      <section class="specimen slider-specimen">
        <div class="label">Disabled</div>
        <UiSlider :model-value="12" v-bind="gain" label="Unavailable gain" :neutral="6" disabled />
      </section>
      <section class="specimen slider-specimen narrow-slider">
        <div class="label">Narrow width</div>
        <UiSlider v-model="longLabelValue" label="Right mirror horizontal amplitude" unit="°"
          :min="0" :max="10" :step=".1" :digits="1" />
      </section>
      <section class="specimen slider-specimen">
        <div class="label">Major ticks</div>
        <UiSlider v-model="majorValue" v-bind="gain" label="Major tick gain" tick-marks="major" />
      </section>
      <section class="specimen slider-specimen">
        <div class="label">Major and minor</div>
        <UiSlider v-model="subdivisionValue" label="Mix" unit="%" :min="0" :max="100" :step="5" :digits="0"
          tick-marks="both" />
      </section>
      <section class="specimen slider-specimen">
        <div class="label">Dense step grid</div>
        <UiSlider v-model="fineGridValue" v-bind="frequency" label="Fine frequency" :step=".01" tick-marks="both" />
      </section>
      <section class="specimen slider-specimen">
        <div class="label">Default gain</div>
        <UiSlider v-model="baselineGain" v-bind="gain" label="Baseline gain" :neutral="6"
          title="Backspace, Delete, or right-click to reset to 6 dB" />
      </section>
    </template>
    <template v-else-if="variant === 'dials'">
      <section class="specimen dial-specimen">
        <div class="label">Phase wrap</div>
        <UiDial v-model="phaseValue" kind="phase" v-bind="phase" title="Phase" />
      </section>
      <section class="specimen dial-specimen">
        <div class="label">Switchable units</div>
        <UiDial v-model="directionValue" v-model:unit="directionUnit" kind="direction"
          v-bind="direction" title="Direction" annotations="right" swappable-unit />
      </section>
      <section class="specimen dial-specimen">
        <div class="label">Dial only</div>
        <UiDial v-model="bareDial" kind="phase" v-bind="phase" label="Standalone phase" />
      </section>
      <section class="specimen dial-specimen">
        <div class="label">Title only</div>
        <UiDial v-model="titleOnlyDial" kind="direction" v-bind="direction" title="Direction" :input="false" />
      </section>
      <section class="specimen dial-specimen">
        <div class="label">Readout only</div>
        <UiDial v-model="inputOnlyDial" kind="direction" v-bind="direction" label="Direction with readout" input />
      </section>
    </template>
    <template v-else>
      <section class="scope-specimen">
        <Chart title="Measured offset" aria-label="Measured offset and zero reference over time"
          :x-domain="[-2, 4]" :y-domain="[-60, 60]" x-label="ms" y-label="µm"
          :x-ticks="[-2, 0, 2, 4]" :y-ticks="[-60, -30, 0, 30, 60]" :height="82">
          <Plot :points="reference" color="var(--ui-muted)" dashed />
          <Plot :points="measured" />
        </Chart>
      </section>
      <div class="scope-specimen"><TimingEditor mode="resize" /></div>
      <div class="scope-specimen"><TimingEditor mode="translate" /></div>
    </template>
  </div>
</template>

<style scoped>
.specimens { display: grid; row-gap: var(--ui-row-gap); }
.specimen {
  display: grid;
  grid-template-columns: max-content minmax(86px, 1fr);
  align-items: center;
  gap: 10px;
}
label, .label { color: var(--ui-text); font-weight: 550; }
.specimens[data-variant="numeric"] .specimen { grid-template-columns: 105px minmax(86px, 130px); }
.specimens .slider-specimen {
  grid-template-columns: 110px minmax(0, 245px);
}
.narrow-slider .ui-slider { max-width: 135px; }
.specimens[data-variant="dials"] .specimen { grid-template-columns: minmax(95px, 125px) minmax(0, 1fr); }
@container (max-width: 300px) {
  .specimens[data-variant="dials"] .specimen { grid-template-columns: minmax(0, 1fr); }
}
@media (max-width: 480px) {
  .specimen { gap: 6px; }
}
</style>
