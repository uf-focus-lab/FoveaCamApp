<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import RangeSlider from "@src/ui/RangeSlider.vue";
import UiToggle from "@src/ui/UiToggle.vue";
import type { CheckerCollectionProgress } from "./checker-collections";
import { DEFAULT_CHECKER_CAPTURE } from "./contract";

defineProps<{
  eye: "L" | "R";
  maxSamples: number;
  progress: CheckerCollectionProgress | null;
  /** Why the controls are off. */
  waiting?: string;
}>();
const count = defineModel<number>({ required: true });
const armed = defineModel<boolean>("armed", { required: true });
</script>

<template>
  <div class="checker-capture">
    <div class="capture-row">
      <RangeSlider v-model="count" :aria-label="`${eye} checker sample count`" :min="1" :max="maxSamples"
        :step="1" :neutral="DEFAULT_CHECKER_CAPTURE.count" :disabled="!!waiting" :title="waiting">
        <span>Samples</span><span>{{ count }}</span>
      </RangeSlider>
      <div class="arm-checker" :title="waiting ?? 'Collect checker frames when saving a capture'">
        <span>Armed</span>
        <UiToggle v-model="armed" :label="`Arm ${eye} checker collection`" :disabled="!!waiting"
          :title="waiting ?? 'Collect checker frames when saving a capture'" />
      </div>
    </div>
    <div class="progress" :class="{ hidden: !progress }" role="status">{{ progress?.count ?? 0 }} / {{ progress?.total ?? count }} frames</div>
  </div>
</template>

<style scoped>
.checker-capture { display: grid; gap: var(--sp-2); min-width: 0; font-size: var(--fs-label); }
.capture-row, .arm-checker { display: flex; align-items: center; gap: var(--sp-4); }
.capture-row { flex-wrap: wrap; }
.capture-row > :first-child { flex: 1 1 13ch; }
.arm-checker { flex: none; }
.progress { font-variant-numeric: tabular-nums; }
.hidden { visibility: hidden; }
</style>
