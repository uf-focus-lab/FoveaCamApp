<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { useId } from "vue";
import UiButton from "@src/ui/UiButton.vue";
import UiToggle from "@src/ui/UiToggle.vue";
import { DEFAULT_MULTI_FOVEA_SCAN_HZ } from "./contract";
import { ROLLING_LIMITS } from "./planner/defaults";
import VisitSlider from "./VisitSlider.vue";

const enabled = defineModel<boolean>("enabled", { required: true });
const baseHz = defineModel<number>("baseHz", { required: true });
const stereo = defineModel<boolean>("stereo", { required: true });
const settingsId = useId();
</script>

<template>
  <div class="auto-select">
    <label title="Detect LED spots and strips in Center Wide">
      <span class="name"><span class="word">Auto </span>select</span> <UiToggle v-model="enabled" label="Auto select targets" title="Detect LED spots and strips in Center Wide" />
    </label>
    <UiButton variant="quiet" icon="sliders" title="Auto selection settings" aria-label="Auto selection settings"
      :popovertarget="settingsId" />
    <div :id="settingsId" popover="auto" class="defaults" role="group" aria-label="Auto selection defaults">
      <VisitSlider v-model="baseHz" label="Base code rate" :min="ROLLING_LIMITS.minHz" :max="ROLLING_LIMITS.maxHz"
        :neutral="DEFAULT_MULTI_FOVEA_SCAN_HZ" :step="0.1" :digits="2" unit="Hz" />
      <label title="Off · one camera, chosen automatically">
        Stereo for new targets <UiToggle v-model="stereo" label="Stereo for new targets" title="Off · one camera, chosen automatically" />
      </label>
    </div>
  </div>
</template>

<style scoped>
.auto-select, label { display: flex; align-items: center; }
.auto-select { gap: var(--sp-2); }
label { flex: 1; justify-content: space-between; gap: var(--sp-4); color: var(--text-muted); font-size: var(--fs-label); white-space: nowrap; }
.defaults { position: fixed; inset: auto; position-area: bottom span-left; position-try-fallbacks: flip-block, flip-inline, flip-block flip-inline;
  margin: var(--sp-4) 0; padding: var(--sp-8); width: calc(var(--w-slider-min) + var(--w-choice)); color: var(--text); background: var(--bg-app);
  border: 1px solid var(--ui-border); border-radius: var(--radius); box-shadow: 0 4px 14px #0006; font: inherit; }
.defaults label { margin-top: var(--sp-8); }
@container roster (width < 700px) {
  .name { text-transform: capitalize; }
  .word { display: none; }
}
@container scene (aspect-ratio >= 4/3) {
  .auto-select { order: 1; width: 100%; }
}
</style>
