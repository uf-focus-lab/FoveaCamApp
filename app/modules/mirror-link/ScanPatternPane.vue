<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<!-- An eye's scan in the drawer: its phases and timing, and beside them what is flown. It is as high
     as the drawer gives it. -->
<script setup lang="ts">
import type { LockFeedback } from './optical-lock';
import { computed } from 'vue';
import { ROLE, THEME } from '@lib/camera-config';
import type { ScanProfile, ScanRefusal, ScanScopeTelemetry, ScanTelemetry } from './contract';
import { refusedFor } from './scan-controls';
import ScanDial from './ScanDial.vue';
import ScanOutcome from './ScanOutcome.vue';
import ZigzagControls from './ZigzagControls.vue';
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
  /** Its settings alone, in two rows: the scan stands on the stage. */
  compact?: boolean;
}>();
const emit = defineEmits<{ lock: [boolean]; patch: [ScopePatch] }>();
const state = computed(() => props.state);
const zigzag = computed(() => state.value.scan_mode === 'zigzag');
</script>
<template>
  <div class="scan-pattern" :class="{ zigzag, compact }">
    <b v-if="eye" class="eye" :style="{ color: THEME[eye] }" :title="ROLE[eye]">{{ eye }}</b>
    <ZigzagControls v-if="zigzag" class="settings" :compact="compact" :locked="locked" :feedback="feedback" @lock="emit('lock', $event)" :state="state" :max-hz="maxHz" :timed="timed"
      :refused="refused" @patch="emit('patch', $event)" />
    <div v-else class="settings dials">
      <ScanDial v-model="state.scan_axis_deg" :refusal="refusedFor(refused, 'scan_axis_deg')" :mode="state.scan_mode" />
      <ScanDial v-model="state.scan_phase" />
    </div>
    <ScanOutcome v-if="!compact" class="outcome" :stacked="zigzag" :state="state" :scope="scope" :flying="flying" :settling="settling" :eye="eye" :timed="timed"
      :refused="refused" :max-hz="maxHz" @patch="emit('patch', $event)" />
  </div>
</template>
<style scoped>
/* The dials over the plot. */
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
/* Its settings fill the height: the plot stands beside them. */
.zigzag {
  grid-template: minmax(0, 1fr) / 1ch max-content minmax(0, 1fr);
  &.compact { grid-template-columns: 1ch minmax(0, 1fr); }
  .outcome { grid-column: 3; min-inline-size: 28ch; max-inline-size: var(--w-slider); }
}
</style>
