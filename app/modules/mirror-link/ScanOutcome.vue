<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<!-- What an eye's scan flies: its plot over its numbers. -->
<script setup lang="ts">
import { computed } from 'vue';
import StateGlyph from '@src/components/StateGlyph.vue';
import type { ScanProfile, ScanRefusal, ScanScopeTelemetry, ScanTelemetry } from './contract';
import { SCAN_HZ_DIGITS, sweepUs } from './scan';
import { refusedFor, scanFrequency, scanFrequencyRange, zigzagCadenceWarning } from './scan-controls';
import ScanScope from './ScanScope.vue';
import ResidualReadout from './ResidualReadout.vue';
import { rasterTiming } from './raster-timing';
import { VALID_TARGET } from '@lib/scan-limit';
import { limitText, shortWindow, validText } from './scan-status';
import type { ScopePatch } from './scope-interaction';
const props = defineProps<{
  state: ScanProfile;
  scope?: ScanScopeTelemetry | null;
  /** The eye's running scan. */
  flying?: ScanTelemetry | null;
  /** The scan still follows an edit. */
  settling?: boolean;
  eye?: 'L' | 'R';
  timed?: boolean;
  refused?: ScanRefusal | null;
  maxHz?: number | null;
  /** The mirrors rest: the numbers are of no flight. */
  resting?: boolean;
}>();
const emit = defineEmits<{ patch: [ScopePatch] }>();
const zigzag = computed(() => props.state.scan_mode === 'zigzag');
const ring = computed(() => props.state.scan_mode === 'ellipse');
const cameraRate = computed(() => 1e6 / (2 * sweepUs(scanFrequency(props.state, scanFrequencyRange(props.state, props.maxHz)))));
const cadenceWarning = computed(() => zigzagCadenceWarning(props.state, props.maxHz, props.timed));
const validFraction = computed(() => props.flying?.valid_fraction ?? null);
const short = computed(() => props.flying && shortWindow(props.flying));
const refusal = computed(() => refusedFor(props.refused));
</script>
<template>
  <div class="outcome">
    <div class="plot">
      <ScanScope :state="state" :scope="scope" :timed="timed" :eye="eye" :fixed-window="zigzag || ring" @patch="emit('patch', $event)" />
    </div>
    <div class="flight-row" :class="{ refused: refusal, resting }">
      <span class="readout" :class="{ 'ui-refused': refused, settling: settling && flying, short }" :title="refusal ?? short ?? (validFraction === null ? 'The exposure window\'s share of the scan\'s period · planned when the scan starts' : `${settling ? 'Settling · ' : ''}The exposure window is ${(validFraction * 100).toFixed(1)}% of the scan\'s period${flying ? limitText(flying) : ''}`)">Valid <b>{{ validFraction === null ? "—" : short ? `${parseInt(validText(validFraction))}/${VALID_TARGET}%` : validText(validFraction) }}<StateGlyph v-if="refusal || short" class="short-mark" :state="refusal ? 'fault' : 'warning'" :size="12" :title="refusal ?? short ?? undefined" /></b></span>
      <ResidualReadout class="flown" span :residual="flying?.residual" :settling="settling" />
      <span v-if="ring" class="rate" title="The camera takes one frame every two orbits · exposure 1 orbit">Rate <b>{{ Number(cameraRate.toFixed(SCAN_HZ_DIGITS)) }} fps</b></span>
      <span v-else-if="zigzag" class="rate" :title="cadenceWarning ?? undefined">Frame period <b>{{ (rasterTiming(state).periodUs / 1000).toFixed(3) }} ms</b>
        <StateGlyph class="cadence" :class="{ hidden: !cadenceWarning }" state="warning" :size="12" :title="cadenceWarning ?? undefined" /></span>
    </div>
  </div>
</template>
<style scoped lang="scss">
.outcome { display: grid; align-content: start; gap: var(--sp-2); min-inline-size: 0; contain: inline-size; }
.plot { aspect-ratio: 360 / 137; min-inline-size: 0; }
/* The numbers in two columns; their mark ends the third row. */
.flight-row {
  display: grid;
  grid-template: repeat(3, var(--h-table-row)) / minmax(max-content, 3fr) minmax(max-content, 2fr);
  column-gap: var(--sp-8);
  font-size: var(--fs-label); line-height: var(--h-table-row); white-space: nowrap; color: var(--text-muted); font-variant-numeric: tabular-nums;
  .flown { display: contents; }
  .readout, .rate, :deep(.flown > span) { display: flex; justify-content: space-between; }
  .readout { grid-area: 1 / 1; }
  :deep(.flown > span) { grid-area: 2 / 1; }
  :deep(.flown > span + span) { grid-area: 1 / 2; }
  :deep(.flown > span + span + span) { grid-area: 2 / 2; }
  :deep(.flown > .state-glyph) { grid-area: 3 / 2; align-self: center; justify-self: end; }
  .rate { grid-area: 3 / 1 / auto / -1; inline-size: 0; justify-content: start; gap: var(--sp-4); }
  :deep(b) { inline-size: auto; font-weight: inherit; color: var(--text); }
  &.refused .flown :deep(.state-glyph) { visibility: hidden; }
  &.resting :deep(b) { color: var(--text-faint); }
}
.ui-refused b, .settling b { color: inherit; }
.short b { color: var(--warn); }
.short-mark { margin-inline-start: var(--sp-4); vertical-align: -2px; }
.hidden { visibility: hidden; }
</style>
