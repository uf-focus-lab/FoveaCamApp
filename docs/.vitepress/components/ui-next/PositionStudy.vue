<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import UiSegmented from '../../../../app/src/ui/UiSegmented.vue';
import UiToggle from '../../../../app/src/ui/UiToggle.vue';
import UiPosView, { type Position } from '../../../../app/src/ui/UiPosView.vue';
import PositionTrajectories from './PositionTrajectories.vue';

const presets = [
  { value: 'center', label: 'Center' },
  { value: 'upper', label: 'Upper right' },
  { value: 'lower', label: 'Lower left' },
  { value: 'precision', label: 'Six decimals' },
] as const;
type Preset = (typeof presets)[number]['value'];
const positions: Record<Preset, Position> = {
  center: { x: 0, y: 0 },
  upper: { x: 200, y: -200 },
  lower: { x: -200, y: 200 },
  precision: { x: -149.812345, y: 4.032115 },
};
const preset = ref<Preset | null>('center');
const position = ref<Position>(positions.center);
const delayed = ref(false);
const connected = ref(true);
const direction = ref<'down' | 'up'>('down');
const gain = ref<'quarter' | 'half'>('quarter');
const fineRatios = [
  { value: 'quarter', label: '0.25×' },
  { value: 'half', label: '0.5×' },
] as const;
const fineRatio = computed(() => gain.value === 'half' ? .5 : .25);
const readout = computed(() => preset.value === 'precision' ? { digits: 6, unit: 'mV' } : { digits: 1, unit: 'V' });
const pending = new Set<ReturnType<typeof setTimeout>>();

function clearFeedback() {
  for (const timer of pending) clearTimeout(timer);
  pending.clear();
}

watch(preset, (value) => {
  if (!value) return;
  clearFeedback();
  position.value = positions[value];
});
onBeforeUnmount(clearFeedback);

function steer(next: Position) {
  preset.value = null;
  if (!delayed.value) {
    clearFeedback();
    position.value = next;
    return;
  }
  const timer = setTimeout(() => {
    pending.delete(timer);
    position.value = next;
  }, 180);
  pending.add(timer);
}
</script>

<template>
  <div class="position-study">
    <div class="study-actions">
      <UiSegmented v-model="preset" label="Sample position" :options="presets" />
      <label class="study-toggle">
        <UiToggle v-model="delayed" label="Lagged feedback" />
        <span>Lagged feedback</span>
      </label>
      <label class="study-toggle">
        <UiToggle :model-value="direction === 'up'" label="Y increases upward"
          @update:model-value="direction = $event ? 'up' : 'down'" />
        <span>Y increases upward</span>
      </label>
      <label class="study-toggle">
        <UiToggle v-model="connected" label="Steering enabled" />
        <span>Steering enabled</span>
      </label>
    </div>
    <div class="study-modifiers">
      <div class="study-actions">
        <span>Fine gain per key</span>
        <UiSegmented v-model="gain" label="Fine gain per key" :options="fineRatios" />
      </div>
      <p>Hold <kbd>⌘</kbd> or <kbd>Ctrl</kbd> when starting a drag to move from the current position.
        Add <kbd>Shift</kbd> or <kbd>Alt</kbd> to slow it to {{ fineRatio }}× per key, or hold both for {{ fineRatio ** 2 }}×.</p>
    </div>
    <div class="study-samples">
      <section class="sample sample-live">
        <h3>Live steering</h3>
        <UiPosView :pos="position" v-bind="readout" tone="left" interactive :disabled="!connected"
          :relative-fine-ratio="fineRatio" :y-direction="direction"
          label="Live mirror steering" @move="steer" />
      </section>
      <section class="sample sample-narrow">
        <h3>Narrow display</h3>
        <UiPosView :pos="position" v-bind="readout" tone="right" :y-direction="direction" label="Read-only scan position">
          <ellipse :cx="position.x" :cy="position.y" rx="102" ry="72" fill="none" stroke="var(--ui-success)"
            stroke-opacity=".7" stroke-width="1.25" vector-effect="non-scaling-stroke" />
        </UiPosView>
      </section>
    </div>
    <PositionTrajectories />
  </div>
</template>

<style scoped>
.position-study { padding: 12px 16px 16px; }
.study-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 16px; }
.study-actions :deep(.ui-segmented) { max-inline-size: 100%; flex-wrap: wrap; }
.study-toggle { display: inline-flex; align-items: center; gap: 5px; white-space: nowrap; }
.study-modifiers { margin-block: 12px 16px; }
.study-modifiers .study-actions { gap: 8px; }
.study-modifiers p { margin: 6px 0 0; font-size: 12px; line-height: 1.5; color: var(--ui-muted); }
.study-modifiers kbd { font: inherit; font-weight: 650; color: var(--ui-text); }
.study-samples { display: flex; flex-wrap: wrap; align-items: start; column-gap: 24px; row-gap: 20px; }
.sample { flex: 0 1 264px; min-inline-size: 0; }
.sample-narrow { flex-basis: 128px; }
.sample h3 { margin: 0 0 7px; border: 0; padding: 0; color: var(--ui-muted); font: 550 12px/16px system-ui, sans-serif; }
</style>
