<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<!-- An eye's scan in the drawer: its phases and timing, and beside them what is flown. It is as high
     as the drawer gives it. -->
<script setup lang="ts">
import type { LockFeedback } from './optical-lock';
import { computed } from 'vue';
import StateGlyph from '@src/components/StateGlyph.vue';
import { ROLE, THEME } from '@lib/camera-config';
import type { ScanProfile, ScanRefusal, ScanScopeTelemetry, ScanTelemetry } from './contract';
import { SCAN_HZ_DIGITS, sweepUs } from './scan';
import { refusedFor, scanFrequency, scanFrequencyRange, zigzagCadenceWarning } from './scan-controls';
import ScanDial from './ScanDial.vue';
import ScanScope from './ScanScope.vue';
import ResidualReadout from './ResidualReadout.vue';
import ZigzagControls from './ZigzagControls.vue';
import { rasterTiming } from './raster-timing';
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
  maxHz?: number | null;
}>();
const emit = defineEmits<{ lock: [boolean]; patch: [ScopePatch] }>();
const state = computed(() => props.state);
const zigzag = computed(() => state.value.scan_mode === 'zigzag');
const ring = computed(() => state.value.scan_mode === 'ellipse');
const cameraRate = computed(() => 1e6 / (2 * sweepUs(scanFrequency(state.value, scanFrequencyRange(state.value, props.maxHz)))));
const cadenceWarning = computed(() => zigzagCadenceWarning(state.value, props.maxHz, props.timed));
const validFraction = computed(() => props.flying?.valid_fraction ?? null);
const short = computed(() => props.flying && shortWindow(props.flying));
const refusal = computed(() => refusedFor(props.refused));
</script>
<template>
  <div class="scan-pattern" :class="{ zigzag }">
    <b v-if="eye" class="eye" :style="{ color: THEME[eye] }" :title="ROLE[eye]">{{ eye }}</b>
    <ZigzagControls v-if="zigzag" class="settings" :locked="locked" :feedback="feedback" @lock="emit('lock', $event)" :state="state" :max-hz="maxHz" :timed="timed"
      :refused="refused" @patch="emit('patch', $event)" />
    <div v-else class="settings dials">
      <ScanDial v-model="state.scan_axis_deg" :refusal="refusedFor(refused, 'scan_axis_deg')" :mode="state.scan_mode" />
      <ScanDial v-model="state.scan_phase" />
    </div>
    <div class="outcome">
      <div class="plot">
        <ScanScope :state="state" :scope="scope" :timed="timed" :eye="eye" :fixed-window="zigzag || ring" @patch="emit('patch', $event)" />
      </div>
      <div class="flight-row" :class="{ refused: refusal }">
        <span class="readout" :class="{ 'ui-refused': refused, settling: settling && flying, short }" :title="refusal ?? short ?? (validFraction === null ? 'Valid window · planned when the scan starts' : `${settling ? 'Settling · ' : ''}Valid window ${(validFraction * 100).toFixed(1)}%${flying ? limitText(flying) : ''}`)">Valid <b v-if="validFraction === null">—</b><b v-else>{{ validText(validFraction) }}<StateGlyph v-if="short" class="short-mark" state="warning" :size="12" :title="short" /></b></span>
        <ResidualReadout class="flown" span :residual="flying?.residual" :settling="settling" />
        <StateGlyph class="refusal" :class="{ hidden: !refusal }" state="fault" :size="12" :title="refusal ?? undefined" />
        <span v-if="ring" class="rate" title="The camera takes one frame every two orbits · exposure 1 orbit">Camera <b>{{ Number(cameraRate.toFixed(SCAN_HZ_DIGITS)) }} fps</b></span>
        <span v-else-if="zigzag" class="rate" :title="cadenceWarning ?? undefined">Frame period <b>{{ (rasterTiming(state).periodUs / 1000).toFixed(3) }} ms</b>
          <StateGlyph class="cadence" :class="{ hidden: !cadenceWarning }" state="warning" :size="12" :title="cadenceWarning ?? undefined" /></span>
      </div>
    </div>
  </div>
</template>
<style scoped lang="scss">
/* The dials over the plot, the plot's numbers at its right. */
.scan-pattern {
  display: grid;
  grid-template: auto minmax(0, 1fr) / 1ch minmax(0, 1fr);
  gap: var(--sp-4);
  min-inline-size: 0;
  min-block-size: 0;
}
.outcome { grid-column: 2; }
.eye { font: 600 var(--fs-label)/var(--h-control) var(--font-mono); }
.dials { display: flex; gap: var(--sp-4); }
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
/* Its settings fill the height: the plot stands beside them, the numbers under it. */
.zigzag {
  grid-template: minmax(0, 1fr) / 1ch max-content minmax(0, 1fr);
  .outcome { grid-column: 3; flex-direction: column; gap: var(--sp-2); min-inline-size: 28ch; max-inline-size: var(--w-slider); }
  .plot { block-size: auto; flex: none; }
  .flight-row {
    grid-template-columns: repeat(4, max-content) 12px;
    justify-content: space-between;
    .readout, :deep(.flown > span) { grid-column: auto; display: block; }
    :deep(b) { display: block; }
    :deep(.ringing) { inline-size: 8ch; }
    .readout b { inline-size: 6ch; }
    .refusal, :deep(.flown > .state-glyph) { grid-area: 1 / 5; align-self: end; }
    .rate { grid-column: 1 / -1; justify-content: start; gap: var(--sp-4); }
  }
}
.ui-refused b, .settling b { color: inherit; }
.short b { color: var(--warn); }
.short-mark { margin-inline-start: var(--sp-4); vertical-align: -2px; }
.hidden { visibility: hidden; }
</style>
