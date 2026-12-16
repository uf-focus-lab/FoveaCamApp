<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed, ref, useId } from "vue";
import UiButton from "@src/ui/UiButton.vue";
import UiIcon from "@src/ui/UiIcon.vue";
import UiNumberField from "@src/ui/UiNumberField.vue";
import UiToggle from "@src/ui/UiToggle.vue";
import { DEFAULT_VERGENCE, type TargetDefinition, type VergenceSettings } from "./planner/targets";

const props = defineProps<{
  target: TargetDefinition; status: string; reason?: string; distanceMm?: number | null;
}>();
const expanded = ref(true);
const bodyId = useId();
const settingsId = useId();
const stereo = computed(() => props.target.enabled && props.target.eyes === "stereo");
const manualDisabled = computed(() => !props.target.enabled || !!props.target.autoVergence);
const autoBlocked = computed(() => {
  if (!stereo.value) return "Auto vergence requires an enabled stereo target";
  const { program } = props.target;
  if (program.kind === "object" && (program.rightExposureUs ?? program.exposureUs) !== program.exposureUs)
    return "Auto vergence requires equal left and right exposures";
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
      <button type="button" class="disclosure" :aria-expanded="expanded" :aria-controls="bodyId" @click="expanded = !expanded">
        <UiIcon :name="expanded ? 'chevron-down' : 'chevron-right'" /> Vergence
      </button>
      <label>Auto
        <UiToggle label="Auto vergence" :model-value="!!target.autoVergence" :disabled="!!autoBlocked && !target.autoVergence"
          :title="!target.autoVergence ? autoBlocked : undefined" @update:model-value="target.autoVergence = $event" />
      </label>
      <UiButton icon="sliders" variant="quiet" aria-label="Auto vergence settings" title="Auto vergence settings"
        :disabled="!stereo" :popovertarget="settingsId" />
    </div>
    <div v-show="expanded" :id="bodyId" class="body">
      <div class="row">
        <span>Distance</span>
        <label class="distance">
          <span aria-hidden="true">∞</span>
          <UiToggle label="Infinite distance" :model-value="target.distanceMm === null" :disabled="manualDisabled"
            @update:model-value="target.distanceMm = $event ? null : 5000" />
        </label>
        <UiNumberField v-if="target.distanceMm !== null" v-model="target.distanceMm" label="Distance"
          :min="1" :max="1000000" :digits="0" :step="100" unit="mm" :disabled="manualDisabled" />
      </div>
      <div v-if="stereo && target.autoVergence" class="row status" :title="reason">
        <span>{{ status }}</span>
        <span v-if="distanceMm != null">{{ (distanceMm / 1000).toFixed(2) }} m</span>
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
.vergence { border-block: 1px solid var(--border); }
.bar, .row, label, .disclosure { display: flex; align-items: center; gap: 6px; }
.bar { min-height: 36px; }
.disclosure { flex: 1; align-self: stretch; border: 0; background: none; padding: 0;
  cursor: pointer; color: inherit; font: inherit; font-weight: 600; }
.disclosure svg { color: var(--text-muted); }
.body { display: grid; gap: 6px; padding-bottom: 8px; }
.row > :first-child { margin-right: auto; }
.row :deep(.number) { width: 100px; }
.distance > span { color: var(--text-muted); font-size: 16px; }
.status { color: var(--text-muted); }
.parameters { position: fixed; inset: auto; position-area: bottom span-left; position-try-fallbacks: flip-block;
  margin: 4px 0; padding: 8px; min-width: 220px; color: var(--text); background: var(--bg-app);
  border: 1px solid var(--ui-border); border-radius: 7px; box-shadow: 0 4px 14px #0006; font: inherit; }
.parameters .row + .row { margin-top: 6px; }
</style>
