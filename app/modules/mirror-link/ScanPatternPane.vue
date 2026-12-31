<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<!-- An eye's phases and timing, in the drawer. -->
<script setup lang="ts">
import UiCameraMark from "@src/ui/UiCameraMark.vue";
import type { LockFeedback } from './optical-lock';
import { computed } from 'vue';
import type { ScanProfile, ScanRefusal } from './contract';
import { refusedFor } from './scan-controls';
import ScanDial from './ScanDial.vue';
import ZigzagControls from './ZigzagControls.vue';
import type { ScopePatch } from './scope-interaction';
const props = defineProps<{
  state: ScanProfile;
  locked?: boolean;
  feedback?: LockFeedback | null;
  eye?: 'L' | 'R';
  timed?: boolean;
  refused?: ScanRefusal | null;
  maxHz?: number | null;
  /** In two rows of settings, or one of dials. */
  compact?: boolean;
}>();
const emit = defineEmits<{ lock: [boolean]; patch: [ScopePatch] }>();
const state = computed(() => props.state);
const zigzag = computed(() => state.value.scan_mode === 'zigzag');
</script>
<template>
  <div class="scan-pattern" :class="{ zigzag, compact }">
    <UiCameraMark v-if="eye" class="eye" :role="eye" />
    <ZigzagControls v-if="zigzag" class="settings" :compact="compact" :locked="locked" :feedback="feedback" @lock="emit('lock', $event)" :state="state" :max-hz="maxHz" :timed="timed"
      :refused="refused" @patch="emit('patch', $event)" />
    <div v-else class="settings dials">
      <ScanDial v-model="state.scan_axis_deg" :refusal="refusedFor(refused, 'scan_axis_deg')" :mode="state.scan_mode" />
      <ScanDial v-model="state.scan_phase" />
    </div>
  </div>
</template>
<style scoped>
.scan-pattern { display: grid; grid-template-columns: 1ch minmax(0, 1fr); align-content: start; gap: var(--sp-4); min-inline-size: 0; }
.eye { font: var(--fw-strong) var(--fs-label)/var(--h-control) var(--font-mono); }
.dials { display: grid; justify-items: start; gap: var(--sp-4); }
.compact .dials { display: flex; }
</style>
