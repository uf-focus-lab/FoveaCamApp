<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed } from "vue";
import UiSegmented from "@src/ui/UiSegmented.vue";
import UiButton from "@src/ui/UiButton.vue";
import TargetSymbol from "./TargetSymbol.vue";
import { changeProgram } from "./planner/defaults";
import type { RollingField } from "./planner/field";
import type { TargetDefinition } from "./planner/targets";

const props = defineProps<{
  target: TargetDefinition; compact?: boolean; canTrack: boolean; field?: RollingField | null;
}>();
const emit = defineEmits<{ motion: [mode: "track" | "fixed"]; programChanged: [] }>();
// A scan's default size comes from the calibrated field.
const programs = computed(() => [
  { label: "Object", value: "object" },
  { label: "1D ring", value: "ring", disabled: !props.field },
  { label: "2D strip", value: "strip", disabled: !props.field },
] as const);

function selectProgram(kind: TargetDefinition["program"]["kind"] | null) {
  const target = props.target;
  if (!kind || kind === target.program.kind) return;
  changeProgram(target, kind, props.field);
  if (kind !== "object" && target.eyes !== "stereo") target.autoVergence = false;
  emit("programChanged");
}
</script>

<template>
  <div v-if="!target.autoSelected" class="modes" :class="{ compact }">
    <UiButton :pressed="target.location.kind === 'track'" :disabled="!canTrack"
      :title="canTrack ? 'Track motion' : 'No wide region'" aria-label="Track motion" @click="emit('motion', target.location.kind === 'track' ? 'fixed' : 'track')">
      <TargetSymbol mode="track" /><span v-if="!compact">Track</span>
    </UiButton>
    <UiSegmented :options="programs" class="programs" label="Content" :model-value="target.program.kind"
      @update:model-value="selectProgram">
      <template #option="{ option }">
        <TargetSymbol :mode="option.value" :title="option.disabled ? option.label + ' · No wide region' : option.label" />
        <span v-if="!compact">{{ option.label }}</span>
      </template>
    </UiSegmented>
  </div>
</template>

<style scoped>
.modes { display: flex; gap: 6px; }
.programs { flex: 1; min-width: 0; }
.programs :deep(button) { flex: 1; }
.modes :deep(.button-label) { display: inline-flex; gap: 5px; align-items: center; }
.compact { --ui-control-height: 22px; gap: 4px; }
.compact :deep(.ui-control) { padding: 0; }
</style>
