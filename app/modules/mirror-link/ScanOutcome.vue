<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<!-- What an eye's scan flies: its plot, and its numbers at the right or, `stacked`, below. -->
<script setup lang="ts">
import { computed } from 'vue';
import StateGlyph from '@src/components/StateGlyph.vue';
import type { ScanProfile, ScanRefusal, ScanScopeTelemetry, ScanTelemetry } from './contract';
import { SCAN_HZ_DIGITS, sweepUs } from './scan';
import { refusedFor, scanFrequency, scanFrequencyRange, zigzagCadenceWarning } from './scan-controls';
import ScanScope from './ScanScope.vue';
import ResidualReadout from './ResidualReadout.vue';
import { rasterTiming } from './raster-timing';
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
  stacked?: boolean;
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
  <div class="outcome" :class="{ stacked }">
    <div class="plot">
      <ScanScope :state="state" :scope="scope" :timed="timed" :eye="eye" :fixed-window="zigzag || ring" @patch="emit('patch', $event)" />
    </div>
    <div class="flight-row" :class="{ refused: refusal }">
      <span class="readout" :class="{ 'ui-refused': refused, settling: settling && flying, short }" :title="refusal ?? short ?? (validFraction === null ? 'Valid window · planned when the scan starts' : `${settling ? 'Settling · ' : ''}Valid window ${(validFraction * 100).toFixed(1)}%${flying ? limitText(flying) : ''}`)">Valid <b v-if="validFraction === null">—</b><b v-else>{{ validText(validFraction) }}<StateGlyph v-if="short" class="short-mark" state="warning" :size="12" :title="short" /></b></span>
      <ResidualReadout class="flown" span :residual="flying?.residual" :settling="settling" />
      <StateGlyph class="refusal" :class="{ hidden: !refusal }" state="fault" :size="12" :title="refusal ?? undefined" />
      <span v-if="ring" class="rate" title="The camera takes one frame every two orbits · exposure 1 orbit">Rate <b>{{ Number(cameraRate.toFixed(SCAN_HZ_DIGITS)) }} fps</b></span>
      <span v-else-if="zigzag" class="rate" :title="cadenceWarning ?? undefined">Frame period <b>{{ (rasterTiming(state).periodUs / 1000).toFixed(3) }} ms</b>
        <StateGlyph class="cadence" :class="{ hidden: !cadenceWarning }" state="warning" :size="12" :title="cadenceWarning ?? undefined" /></span>
    </div>
  </div>
</template>
<style scoped lang="scss">
/* Its dials, not its plot, say how wide a column is. */
.outcome { display: flex; gap: var(--sp-12); min-inline-size: 0; min-block-size: 0; contain: inline-size; }
/* As large as the height allows, and as the numbers beside it leave room. */
.plot { block-size: 100%; aspect-ratio: 360 / 137; min-inline-size: 0; }
.flight-row {
  flex: none;
  display: grid; grid-template-columns: 15ch 12px; align-content: start; column-gap: var(--sp-4);
  font-size: var(--fs-label); line-height: var(--h-table-row); white-space: nowrap; color: var(--text-muted); font-variant-numeric: tabular-nums;
  .flown { display: contents; }
  .readout, .rate, :deep(.flown > span) { grid-column: 1; display: flex; justify-content: space-between; }
  :deep(b) { inline-size: auto; font-weight: inherit; color: var(--text); }
  .refusal, :deep(.flown > .state-glyph) { grid-area: 2 / 2; align-self: center; }
  &.refused .flown :deep(.state-glyph) { visibility: hidden; }
}
/* The numbers in two columns; their mark ends the third row. */
.stacked {
  flex-direction: column;
  gap: var(--sp-2);
  .plot { block-size: auto; flex: none; }
  .flight-row {
    grid-template: repeat(3, var(--h-table-row)) / minmax(max-content, 3fr) minmax(max-content, 2fr);
    column-gap: var(--sp-8);
    .readout { grid-area: 1 / 1; }
    :deep(.flown > span) { grid-area: 2 / 1; }
    :deep(.flown > span + span) { grid-area: 1 / 2; }
    :deep(.flown > span + span + span) { grid-area: 2 / 2; }
    .refusal, :deep(.flown > .state-glyph) { grid-area: 3 / 2; justify-self: end; }
    .rate { grid-area: 3 / 1 / auto / -1; inline-size: 0; justify-content: start; gap: var(--sp-4); }
  }
}
.ui-refused b, .settling b { color: inherit; }
.short b { color: var(--warn); }
.short-mark { margin-inline-start: var(--sp-4); vertical-align: -2px; }
.hidden { visibility: hidden; }
</style>
