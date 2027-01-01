<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed } from "vue";
import UiSegmented from "@src/ui/UiSegmented.vue";
import UiButton from "@src/ui/UiButton.vue";
import TargetSymbol from "./TargetSymbol.vue";
import { NO_FIELD } from "./rolling-view";
import { changeProgram } from "./planner/defaults";
import type { RollingField } from "./planner/field";
import type { TargetDefinition } from "./planner/targets";

const props = defineProps<{
  target: TargetDefinition; compact?: boolean; canTrack: boolean; field?: RollingField | null;
}>();
const emit = defineEmits<{ motion: [mode: "track" | "fixed"]; programChanged: [] }>();
// A scan's default size comes from the calibrated field.
const scan = (name: string) => props.field ? {} : { disabled: true, title: `${name} · ${NO_FIELD}` };
const programs = computed(() => [
  { label: "Object", value: "object" },
  { label: "1D ring", value: "ring", ...scan("1D ring") },
  { label: "2D strip", value: "strip", ...scan("2D strip") },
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
    <UiButton class="motion" :pressed="target.location.kind === 'track'" :disabled="!canTrack"
      :title="canTrack ? 'Track motion' : NO_FIELD" aria-label="Track motion" @click="emit('motion', target.location.kind === 'track' ? 'fixed' : 'track')">
      <TargetSymbol mode="track" /><span v-if="!compact">Track</span>
    </UiButton>
    <UiSegmented wide :options="programs" class="programs" label="Content" :model-value="target.program.kind"
      @update:model-value="selectProgram">
      <template #option="{ option }">
        <TargetSymbol :mode="option.value" :title="option.title ?? option.label" />
        <span v-if="!compact">{{ option.label }}</span>
      </template>
    </UiSegmented>
  </div>
</template>

<style scoped>
.modes { display: flex; gap: var(--sp-6); }
.programs { flex: 1; min-width: 0; }
.modes :deep(.button-label) { display: inline-flex; gap: var(--sp-4); align-items: center; }
.compact { gap: var(--sp-4); }
.compact .motion { padding: 0; }
</style>
