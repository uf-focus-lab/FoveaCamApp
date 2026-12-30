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
    <div class="settings">
      <ZigzagControls v-if="zigzag" :waiting="waiting" :locked="locked" :feedback="feedback" @lock="emit('lock', $event)" :state="state" :max-hz="maxHz" :timed="timed" :amplitude-default="zigzagAmplitudeDefault"
        :amplitude-max="zigzagAmplitudeMax" :refused="refused" @patch="emit('patch', $event)" @reset-amplitude="emit('resetAmplitude', $event)" />
      <template v-else>
        <div class="parameters">
          <RangeSlider v-model="frequency" tick-marks="both" :class="{ 'ui-refused': refusedKey('scan_hz') }" :aria-invalid="invalid('scan_hz')" :aria-label="ring ? 'Orbit frequency' : 'Scan frequency'" :aria-valuetext="`${frequency.toFixed(SCAN_HZ_DIGITS)} hertz`"
            :min="frequencyRange.min" :max="frequencyRange.max" :neutral="frequencyReset" :detents="frequencyDetents"
            :step="0.1" :max-fraction-digits="SCAN_HZ_DIGITS" :title="refusedKey('scan_hz') ?? frequencyHint">
            <span>Freq</span><span class="frequency-value">{{ frequency.toFixed(SCAN_HZ_DIGITS) }} Hz</span>
          </RangeSlider>
          <RangeSlider v-model="state.scan_amp" tick-marks="both" :class="{ 'ui-refused': refusedKey('scan_amp') }" :aria-invalid="invalid('scan_amp')" aria-label="Scan amplitude" :min="SCAN_AMP_RANGE.min" :max="amplitudeMax ?? SCAN_AMP_RANGE.max" :neutral="amplitudeDefault ?? .5" :step=".01" :title="refusedKey('scan_amp') ?? 'Half the total scan span in degrees. Right-click restores the calibrated default.'"><span>Amp</span><span>{{ state.scan_amp.toFixed(2) }}°</span></RangeSlider>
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
    </div>
    <div class="outcome">
      <ScanScope :state="state" :scope="scope" :timed="timed" :eye="eye" :fixed-window="zigzag || ring" @patch="emit('patch', $event)" />
      <div class="flight-row" :class="{ refused: refusal }">
        <span class="readout" :class="{ 'ui-refused': refused, settling: settling && flying, short }" :title="refusal ?? short ?? (validFraction === null ? 'Valid window · planned when the scan starts' : `${settling ? 'Settling · ' : ''}Valid window ${(validFraction * 100).toFixed(1)}%${flying ? limitText(flying) : ''}`)">Valid <b v-if="validFraction === null">—</b><b v-else>{{ validText(validFraction) }}<StateGlyph v-if="short" class="short-mark" state="warning" :size="12" :title="short" /></b></span>
        <ResidualReadout class="flown" span :residual="flying?.residual" :settling="settling" />
        <StateGlyph class="refusal" :class="{ hidden: !refusal }" state="fault" :size="12" :title="refusal ?? undefined" />
      </div>
    </div>
  </div>
</template>
<style scoped lang="scss">
/* What is asked for, and beside it what is flown. */
.scan-pattern { container-type: inline-size; min-inline-size: 0; display: flex; flex-wrap: wrap; gap: var(--sp-4) var(--sp-8); }
.settings, .outcome { display: grid; align-content: start; gap: var(--sp-4); min-inline-size: 0; }
.settings { flex: 8 1 var(--w-side); }
.outcome { grid-template-columns: minmax(0, var(--w-scope)); flex: 1 1 var(--w-slider-min); }
.parameters { display: grid; grid-template-columns: repeat(auto-fit, minmax(var(--w-slider-min), 1fr)); gap: var(--sp-2) var(--sp-4); }
.direction-row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--sp-4); }
@container (inline-size < 280px) {
  .parameters { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .direction-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; }
  .direction-options { grid-area: 1 / 2; }
  .direction-row > :nth-child(2) { grid-area: 2 / 1 / auto / span 2; }
}
.check-row { display: flex; align-items: center; gap: var(--sp-4); font-size: var(--fs-label); white-space: nowrap; }
.direction-options { margin-inline-start: auto; }
.frequency-value { font-variant-numeric: tabular-nums; }
.timing-row { font-size: var(--fs-label); color: var(--text-muted); font-variant-numeric: tabular-nums; }
/* Each number under its label; one glyph slot ends the row. */
.flight-row {
  display: grid; grid-template-columns: repeat(4, max-content) 12px; justify-content: space-between; column-gap: var(--sp-4);
  font-size: var(--fs-label); line-height: var(--h-table-row); white-space: nowrap; color: var(--text-muted); font-variant-numeric: tabular-nums;
  .flown { display: contents; }
  :deep(b) { display: block; }
  :deep(.state-glyph:not(.short-mark)) { grid-area: 1 / 5; align-self: end; }
  &.refused .flown :deep(.state-glyph) { visibility: hidden; }
}
.flown :deep(.ringing) { inline-size: 8ch; }
.readout b { inline-size: 6ch; font-weight: inherit; color: var(--text); }
.ui-refused b, .settling b { color: inherit; }
.short b { color: var(--warn); }
.short-mark { margin-inline-start: var(--sp-4); vertical-align: -2px; }
.hidden { visibility: hidden; }
</style>
