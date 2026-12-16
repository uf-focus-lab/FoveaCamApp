<script setup lang="ts">
import { computed, ref } from 'vue';
import BrowserDemoWindow from '../../BrowserDemoWindow.vue';
import UiSegmented from '../../../../../app/src/ui/UiSegmented.vue';
import UiSelect from '../UiSelect.vue';
import { applications, calibration, utilityWindows, welcome, windowScene } from './redesign-windows';
import '../ui-next.css';

const props = defineProps<{ gallery: 'welcome' | 'applications' | 'utilities' }>();
const cameraOptions = [
  { value: 'missing', label: 'Missing' },
  { value: 'discovered', label: 'Discovered' },
];
const groupOptions = [
  { value: 'application', label: 'Applications' },
  { value: 'calibration', label: 'Calibration' },
];
const cameraState = ref('missing');
const group = ref('application');
const appId = ref(applications[0].id);
const calibrationId = ref(calibration[0].id);
const utilityId = ref(utilityWindows[0].id);
const connected = computed(() => props.gallery !== 'welcome' || cameraState.value === 'discovered');
const groupScenes = computed(() => group.value === 'calibration' ? calibration : applications);
const selected = computed({
  get: () => {
    if (props.gallery === 'utilities') return utilityId.value;
    return group.value === 'calibration' ? calibrationId.value : appId.value;
  },
  set: value => {
    if (props.gallery === 'utilities') utilityId.value = value;
    else if (group.value === 'calibration') calibrationId.value = value;
    else appId.value = value;
  },
});
const scene = computed(() => props.gallery === 'welcome' ? welcome : windowScene(selected.value) ?? welcome);
const options = computed(() => (props.gallery === 'utilities' ? utilityWindows : groupScenes.value)
  .map(item => ({ value: item.id, label: item.label })));
</script>

<template>
  <div class="window-gallery" :style="{ maxWidth: scene.width + 'px' }">
    <div class="ui-next ui-controls gallery-toolbar">
      <template v-if="gallery === 'welcome'">
        <span>Camera discovery</span>
        <UiSegmented v-model="cameraState" label="Camera discovery" :options="cameraOptions" />
      </template>
      <template v-else>
        <UiSegmented v-if="gallery === 'applications'" v-model="group" label="Sub-application group"
          :options="groupOptions" />
        <label for="gallery-window">Demo window</label>
        <UiSelect id="gallery-window" v-model="selected" :options="options" />
      </template>
    </div>
    <BrowserDemoWindow :key="scene.id" :scene-title="scene.title" :scene-subtitle="scene.subtitle"
      :scene-chrome-title="scene.chromeTitle" :scene-height="scene.height" :resolve-scene="windowScene"
      :preview="scene.preview" :connected="connected" />
  </div>
</template>

<style scoped>
.gallery-toolbar {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 12px;
  align-items: center;
  margin: 20px 0 8px;
  color: var(--vp-c-text-1);
}
.gallery-toolbar :deep(.ui-control),
.gallery-toolbar :deep(.select-wrap) { color: var(--ui-text); }
.window-gallery :deep(.demo-anchor) { margin-top: 0; }
</style>
