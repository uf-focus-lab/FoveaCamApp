<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import type { LockFeedback } from './optical-lock';
import { computed } from 'vue';
import UiToggle from '@src/ui/UiToggle.vue';
import RangeSlider from '@src/ui/RangeSlider.vue';
import StateGlyph from '@src/components/StateGlyph.vue';
import { refusedTitle } from '@lib/motion-status';
import { DEFAULT_SCAN_PROFILE, type ScanProfile, type ScanRefusal, type ScanScopeTelemetry, type ScanTelemetry } from './contract';
import { SCAN_AMP_RANGE, SCAN_HZ_DIGITS, sweepUs } from './scan';
import { scanFrequency, scanFrequencyPatch, scanFrequencyRange } from './scan-controls';
import ScanDial from './ScanDial.vue';
import ScanScope from './ScanScope.vue';
import ResidualReadout from './ResidualReadout.vue';
import ZigzagControls from './ZigzagControls.vue';
import { limitText, shortWindow, validText } from './scan-status';
import type { ScopePatch } from './scope-interaction';
const props = defineProps<{
  state: ScanProfile;
  locked?: boolean;
  feedback?: LockFeedback | null;
  scope?: ScanScopeTelemetry | null;
  /** The eye's running scan. */
  flying?: ScanTelemetry | null;
  /** The scan still follows an edit. */
  settling?: boolean;
  eye?: 'L' | 'R';
  timed?: boolean;
  refused?: ScanRefusal | null;
  amplitudeDefault?: number;
  amplitudeMax?: number;
  maxHz?: number | null;
  zigzagAmplitudeDefault?: [number, number] | null;
  zigzagAmplitudeMax?: [number, number] | null;
  /** Why the Snake's amplitude is off. */
  waiting?: string;
}>();
const emit = defineEmits<{ lock: [boolean]; patch: [ScopePatch]; resetAmplitude: [0 | 1] }>();
const state = computed(() => props.state);
const zigzag = computed(() => state.value.scan_mode === 'zigzag');
const ring = computed(() => state.value.scan_mode === 'ellipse');
const sawtooth = computed(() => state.value.scan_mode === 'sawtooth');
const cameraRate = computed(() => 1e6 / (2 * sweepUs(frequency.value)));
const validFraction = computed(() => props.flying?.valid_fraction ?? null);
const short = computed(() => props.flying && shortWindow(props.flying));
const refusal = computed(() => props.refused ? refusedTitle(props.refused.fault, props.refused.detail) : null);
const refusedKey = (key: string) => props.refused?.keys.includes(key) ? refusal.value : null;
const invalid = (key: string) => refusedKey(key) ? 'true' : undefined;
const ALTERNATING_TITLE = 'Subtract consecutive frames · for emitters that invert every frame';
const frequencyRange = computed(() => scanFrequencyRange(state.value, props.maxHz));
const frequencyReset = computed(() => Math.min(DEFAULT_SCAN_PROFILE.scan_hz, frequencyRange.value.max));
const frequencyDetents = computed(() => [frequencyRange.value.max]);
const frequency = computed({
  get: () => scanFrequency(state.value, frequencyRange.value),
  set: value => {
    if (value !== frequency.value) emit('patch', scanFrequencyPatch(state.value, value, props.maxHz));
  },
});
const frequencyHint = computed(() => {
  const meaning = ring.value ? 'Orbits per second. The camera takes one frame every two orbits.' : 'Forward sweeps per second.';
  return `${meaning} Maximum ${frequencyRange.value.max.toFixed(SCAN_HZ_DIGITS)} Hz. Right-click restores ${frequencyReset.value.toFixed(SCAN_HZ_DIGITS)} Hz.`;
});
</script>
<template>
  <div class="scan-pattern">
    <ZigzagControls v-if="zigzag" :waiting="waiting" :locked="locked" :feedback="feedback" @lock="emit('lock', $event)" :state="state" :max-hz="maxHz" :timed="timed" :amplitude-default="zigzagAmplitudeDefault"
      :amplitude-max="zigzagAmplitudeMax" :refused="refused" @patch="emit('patch', $event)" @reset-amplitude="emit('resetAmplitude', $event)" />
    <template v-else>
      <div class="parameters">
        <RangeSlider v-model="frequency" tick-marks="both" :class="{ 'ui-refused': refusedKey('scan_hz') }" :aria-invalid="invalid('scan_hz')" :aria-label="ring ? 'Orbit frequency' : 'Scan frequency'" :aria-valuetext="`${frequency.toFixed(SCAN_HZ_DIGITS)} hertz`"
          :min="frequencyRange.min" :max="frequencyRange.max" :neutral="frequencyReset" :detents="frequencyDetents"
          :step="0.1" :max-fraction-digits="SCAN_HZ_DIGITS" :title="refusedKey('scan_hz') ?? frequencyHint">
          <span>{{ ring ? 'Orbit frequency' : 'Frequency' }}</span><span class="frequency-value">{{ frequency.toFixed(SCAN_HZ_DIGITS) }} Hz</span>
        </RangeSlider>
        <RangeSlider v-model="state.scan_amp" tick-marks="both" :class="{ 'ui-refused': refusedKey('scan_amp') }" :aria-invalid="invalid('scan_amp')" aria-label="Scan amplitude" :min="SCAN_AMP_RANGE.min" :max="amplitudeMax ?? SCAN_AMP_RANGE.max" :neutral="amplitudeDefault ?? .5" :step=".01" :title="refusedKey('scan_amp') ?? 'Half the total scan span in degrees. Right-click restores the calibrated default.'"><span>Amplitude</span><span>{{ state.scan_amp.toFixed(2) }}°</span></RangeSlider>
        <RangeSlider v-if="ring" v-model="state.scan_ratio" tick-marks="both" :class="{ 'ui-refused': refusedKey('scan_ratio') }" :aria-invalid="invalid('scan_ratio')" aria-label="Ring axis ratio" :min="0" :max="1" :neutral="1" :step=".01" :detents="[0]" :title="refusedKey('scan_ratio') ?? 'Minor-to-major radius. Zero is a line.'"><span>Ratio</span><span>{{ state.scan_ratio > 0 ? state.scan_ratio.toFixed(2) : 'line' }}</span></RangeSlider>
      </div>
      <div class="direction-row">
        <ScanDial v-model="state.scan_axis_deg" :refusal="refusedKey('scan_axis_deg')" :mode="state.scan_mode" />
        <ScanDial v-model="state.scan_phase" />
        <div v-if="sawtooth" class="check-row direction-options" :title="ALTERNATING_TITLE">
          <span>Alternating</span>
          <UiToggle label="Alternating" :title="ALTERNATING_TITLE" :model-value="state.alternating" @update:model-value="emit('patch', { alternating: $event })" />
        </div>
      </div>
    </template>
    <div v-if="ring" class="timing-row">Camera {{ Number(cameraRate.toFixed(SCAN_HZ_DIGITS)) }} fps · Exposure 1 orbit</div>
    <div class="flight-row" :class="{ refused: refusal }">
      <span class="readout" :class="{ 'ui-refused': refused, settling: settling && flying, short }" :title="refusal ?? short ?? (validFraction === null ? 'Valid window · planned when the scan starts' : `${settling ? 'Settling · ' : ''}Valid window ${(validFraction * 100).toFixed(1)}%${flying ? limitText(flying) : ''}`)">Valid <b v-if="validFraction === null">—</b><b v-else>{{ validText(validFraction) }}<StateGlyph v-if="short" class="short-mark" state="warning" :size="12" :title="short" /></b></span>
      <ResidualReadout class="flown" span :residual="flying?.residual" :settling="settling" />
      <StateGlyph class="refusal" :class="{ hidden: !refusal }" state="fault" :size="12" :title="refusal ?? undefined" />
    </div>
    <ScanScope :state="state" :scope="scope" :timed="timed" :eye="eye" :fixed-window="zigzag || ring" @patch="emit('patch', $event)" />
  </div>
</template>
<style scoped lang="scss">
.scan-pattern { width:100%; min-width:0; display:grid; gap:.4em; }
.parameters { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); column-gap:1em; row-gap:.35em; min-width:0; > * { min-width:0; } }
.direction-row { display:flex; flex-wrap:wrap; align-items:center; gap:.35em .65em; }
.direction-options { display:flex; flex-wrap:wrap; align-items:center; gap:.4em .65em; margin-inline-start:auto; }
.check-row { display:flex; align-items:center; gap:.4em; font-size:.75em; white-space:nowrap; }
.frequency-value { font-variant-numeric:tabular-nums; }
.timing-row { display:flex; flex-wrap:wrap; gap:.2em .65em; font-size:.75em; color:var(--text-muted); font-variant-numeric:tabular-nums; }
// Each number under its label, so the four fit the narrowest pane; one glyph slot ends the row.
.flight-row {
  display:grid; grid-template-columns:repeat(4,max-content) 12px; justify-content:end; column-gap:1ch;
  font-size:.75em; line-height:1.3; white-space:nowrap; color:var(--text-muted); font-variant-numeric:tabular-nums;
  .flown { display:contents; }
  :deep(b) { display:block; }
  :deep(.state-glyph:not(.short-mark)) { grid-area:1 / 5; align-self:end; }
  &.refused .flown :deep(.state-glyph) { visibility:hidden; }
}
.readout b { width:6ch; font-weight:inherit; color:var(--text); }
.ui-refused b, .settling b { color:inherit; }
.short b { color:var(--warn); }
.short-mark { margin-inline-start:3px; vertical-align:-2px; }
.hidden { visibility:hidden; }
.parameters :deep(.range-slider-control) { margin:0; --range-slider-hit:2px; font-size:.78em; }
@media (max-width: 520px) {
  .parameters { grid-template-columns: minmax(0, 1fr); }
  .direction-row { flex-direction: column; align-items: stretch; }
}
</style>
