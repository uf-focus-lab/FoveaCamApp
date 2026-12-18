<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import UiSegmented from "@src/ui/UiSegmented.vue";
import UiButton from "@src/ui/UiButton.vue";
import TargetSymbol from "./TargetSymbol.vue";
import { rigTargets, scanDefaultProfile, type RollingScanDefaults } from "./planner/defaults";
import type { TargetDefinition } from "./planner/targets";

const props = defineProps<{
  target: TargetDefinition; compact?: boolean; canTrack: boolean; scanDefaults?: RollingScanDefaults | null;
}>();
const emit = defineEmits<{ motion: [mode: "track" | "fixed"]; programChanged: [] }>();
const programs = [
  { label: "Object", value: "object" }, { label: "1D ring", value: "ring" }, { label: "2D strip", value: "strip" },
] as const;

function changeProgram(kind: TargetDefinition["program"]["kind"] | null) {
  const target = props.target;
  if (!kind || kind === target.program.kind) return;
  const templates = rigTargets();
  const source = templates.find(t => t.program.kind === kind)!;
  if (templates.some(t => t.label === target.label)) target.label = source.label;
  const program = source.program;
  if (program.kind !== "object")
    Object.assign(program.profile, scanDefaultProfile(props.scanDefaults?.[target.eyes][program.kind]));
  target.program = program;
  if (kind !== "object" && target.eyes !== "stereo") target.autoVergence = false;
  emit("programChanged");
}
</script>

<template>
  <div v-if="!target.autoSelected" class="modes" :class="{ compact }">
    <UiButton :pressed="target.location.kind === 'track'" :disabled="!canTrack"
      title="Track motion" aria-label="Track motion" @click="emit('motion', target.location.kind === 'track' ? 'fixed' : 'track')">
      <TargetSymbol mode="track" /><span v-if="!compact">Track</span>
    </UiButton>
    <UiSegmented :options="programs" class="programs" label="Content" :model-value="target.program.kind"
      @update:model-value="changeProgram">
      <template #option="{ option }">
        <TargetSymbol :mode="option.value" :title="option.label" />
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
