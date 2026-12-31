<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed, ref, useId } from "vue";
import UiButton from "@src/ui/UiButton.vue";
import UiNumberField from "@src/ui/UiNumberField.vue";
import UiToggle from "@src/ui/UiToggle.vue";
import { DEFAULT_VERGENCE, type TargetDefinition, type VergenceSettings } from "./planner/targets";

const props = defineProps<{
  target: TargetDefinition; status: string; reason?: string; distanceMm?: number | null;
}>();
/** What a distance starts from when it is no longer infinite. */
const FINITE_DISTANCE_MM = 5000;
const expanded = ref(true);
const bodyId = useId();
const settingsId = useId();
const manualDisabled = computed(() => !props.target.enabled || !!props.target.autoVergence);
const manualReason = computed(() => !props.target.enabled ? "Enable the target to set its distance"
  : props.target.autoVergence ? "Auto vergence sets the distance" : undefined);
const autoBlocked = computed(() => {
  if (!props.target.enabled) return "Enable the target to use auto vergence";
  if (props.target.program.kind !== "object" && props.target.eyes !== "stereo")
    return "Scan auto vergence requires stereo";
});
const fields = [
  { key: "response", label: "Response", min: 0.05, max: 1, step: 0.05, digits: 2 },
  { key: "minScore", label: "Minimum match score", min: 0.5, max: 1, step: 0.01, digits: 2 },
  { key: "maxStepMrad", label: "Maximum step", min: 0.1, max: 3, step: 0.1, digits: 1, unit: "mrad" },
] as const;

function setParameter(key: keyof VergenceSettings, value: number) {
  props.target.vergence = { ...DEFAULT_VERGENCE, ...props.target.vergence, [key]: value };
}
</script>

<template>
  <section class="vergence">
    <div class="bar">
      <UiButton class="disclosure" variant="quiet" :icon="expanded ? 'chevron-down' : 'chevron-right'"
        :aria-expanded="expanded" :aria-controls="bodyId" @click="expanded = !expanded">Vergence</UiButton>
      <span class="status" :class="{ hidden: !target.enabled || !target.autoVergence }" :title="reason">
        {{ status }}<template v-if="distanceMm != null"> · {{ (distanceMm / 1000).toFixed(2) }} m</template>
      </span>
      <label>Auto
        <UiToggle label="Auto vergence" :model-value="!!target.autoVergence" :disabled="!!autoBlocked && !target.autoVergence"
          :title="!target.autoVergence && autoBlocked || 'Auto vergence'" @update:model-value="target.autoVergence = $event" />
      </label>
      <UiButton icon="sliders" variant="quiet" aria-label="Auto vergence settings" title="Auto vergence settings"
        :disabled="!!autoBlocked" :popovertarget="settingsId" />
    </div>
    <div v-show="expanded" :id="bodyId" class="body">
      <div class="row">
        <span>Distance</span>
        <label class="distance">
          <span aria-hidden="true">∞</span>
          <UiToggle label="Infinite distance" :title="manualReason ?? 'Infinite distance'" :model-value="target.distanceMm === null" :disabled="manualDisabled"
            @update:model-value="target.distanceMm = $event ? null : FINITE_DISTANCE_MM" />
        </label>
        <UiNumberField :class="{ hidden: target.distanceMm === null }" :model-value="target.distanceMm ?? FINITE_DISTANCE_MM" label="Distance"
          :min="1" :max="1000000" :digits="0" :step="100" unit="mm" :disabled="manualDisabled || target.distanceMm === null"
          :title="manualReason"
          @update:model-value="target.distanceMm = $event" />
      </div>
    </div>
    <div :id="settingsId" class="parameters" popover="auto" role="group" aria-label="Auto vergence settings">
      <div v-for="field in fields" :key="field.key" class="row">
        <span>{{ field.label }}</span>
        <UiNumberField :label="field.label" :model-value="target.vergence?.[field.key] ?? DEFAULT_VERGENCE[field.key]"
          :min="field.min" :max="field.max" :step="field.step" :digits="field.digits" :unit="'unit' in field ? field.unit : undefined"
          @update:model-value="setParameter(field.key, $event)" />
      </div>
    </div>
  </section>
</template>

<style scoped>
.vergence { anchor-name: --vergence; border-block: 1px solid var(--border); }
.bar, .row, label { display: flex; align-items: center; gap: var(--sp-6); }
label, .row > span, .status { color: var(--text-muted); font-size: var(--fs-label); }
.bar { min-height: calc(var(--h-control) + 2 * var(--sp-2)); }
.disclosure { flex: 1; justify-content: flex-start; padding-inline: 0; }
.hidden { visibility: hidden; }
.body { display: grid; gap: var(--sp-2); padding-bottom: var(--sp-4); }
.row > :first-child { margin-right: auto; }
.row :deep(.number) { width: var(--w-select); }
.distance > span { color: var(--text-muted); font-size: var(--fs-title); }
.status { font-variant-numeric: tabular-nums; white-space: nowrap; }
/* Beside the column, where it covers no other row of it; over it where the column takes the whole width. */
.parameters { position: fixed; inset: auto; position-anchor: --vergence; position-area: left span-bottom;
  position-try-fallbacks: flip-block, bottom span-left, top span-left;
  margin: 0 var(--sp-12); padding: var(--sp-8); min-width: var(--w-slider); color: var(--text); background: var(--bg-app);
  border: 1px solid var(--ui-border); border-radius: var(--radius); box-shadow: 0 4px 14px #0006; font: inherit; }
.parameters .row + .row { margin-top: var(--sp-2); }
</style>
