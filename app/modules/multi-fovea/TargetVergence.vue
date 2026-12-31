<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed, useId } from "vue";
import UiButton from "@src/ui/UiButton.vue";
import UiNumberField from "@src/ui/UiNumberField.vue";
import UiToggle from "@src/ui/UiToggle.vue";
import { DEFAULT_VERGENCE, type TargetDefinition, type VergenceSettings } from "./planner/targets";

const props = defineProps<{
  target: TargetDefinition; status: string; reason?: string; distanceMm?: number | null;
}>();
/** What a distance starts from when it is no longer infinite. */
const FINITE_DISTANCE_MM = 5000;
const settingsId = useId();
const manualDisabled = computed(() => !props.target.enabled || !!props.target.autoVergence);
const manualReason = computed(() => !props.target.enabled ? "Enable the target to set its distance"
  : props.target.autoVergence ? "Auto vergence sets the distance" : undefined);
const autoBlocked = computed(() => {
  if (!props.target.enabled) return "Enable the target to use auto vergence";
  if (props.target.program.kind !== "object" && props.target.eyes !== "stereo")
    return "Scan auto vergence requires stereo";
});
/** While auto vergence measures, the field shows its distance. */
const measured = computed(() => !!props.target.enabled && !!props.target.autoVergence && props.distanceMm != null);
const shownMm = computed(() => measured.value ? Math.round(props.distanceMm!) : props.target.distanceMm);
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
      <span class="name">Vergence</span>
      <span class="status" :class="{ hidden: !target.enabled || !target.autoVergence }" :title="reason ?? status">{{ status }}</span>
      <label title="Infinite distance"><span class="infinity" aria-hidden="true">∞</span>
        <UiToggle class="ui-small" label="Infinite distance" :title="manualReason ?? 'Infinite distance'" :model-value="target.distanceMm === null" :disabled="manualDisabled"
          @update:model-value="target.distanceMm = $event ? null : FINITE_DISTANCE_MM" />
      </label>
      <UiNumberField :class="{ hidden: shownMm === null }" :model-value="shownMm ?? FINITE_DISTANCE_MM" label="Distance"
        :title="measured ? 'Distance · from auto vergence' : manualReason ?? 'Distance'" :min="1" :max="1000000" :digits="0" :step="100" unit="mm" :disabled="manualDisabled || shownMm === null"
        @update:model-value="target.distanceMm = $event" />
      <label>Auto
        <UiToggle class="ui-small" label="Auto vergence" :model-value="!!target.autoVergence" :disabled="!!autoBlocked && !target.autoVergence"
          :title="!target.autoVergence && autoBlocked || 'Auto vergence'" @update:model-value="target.autoVergence = $event" />
      </label>
      <UiButton icon="sliders" variant="quiet" aria-label="Auto vergence settings" title="Auto vergence settings"
        :disabled="!!autoBlocked" :popovertarget="settingsId" />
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
.bar, .row, label { display: flex; align-items: center; gap: var(--sp-6); white-space: nowrap; }
label, .row > span, .status { color: var(--text-muted); font-size: var(--fs-label); }
.bar { gap: var(--sp-4); min-height: calc(var(--h-control) + 2 * var(--sp-2)); }
.name { color: var(--text); font-size: var(--fs-label); }
.hidden { visibility: hidden; }
.bar :deep(.number) { flex: none; width: var(--w-label); }
.parameters .row > :first-child { margin-right: auto; }
.parameters .row :deep(.number) { width: var(--w-select); }
.infinity { font-size: var(--fs-title); }
.status { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* Beside the column, where it covers no other row of it; over it where the column takes the whole width. */
.parameters { position: fixed; inset: auto; position-anchor: --vergence; position-area: left span-bottom;
  position-try-fallbacks: flip-block, bottom span-left, top span-left;
  margin: 0 var(--sp-12); padding: var(--sp-8); min-width: var(--w-slider); color: var(--text); background: var(--bg-app);
  border: 1px solid var(--ui-border); border-radius: var(--radius); box-shadow: 0 4px 14px #0006; font: inherit; }
.parameters .row + .row { margin-top: var(--sp-2); }
</style>
