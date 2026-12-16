<script setup>
import { computed, defineAsyncComponent, ref } from 'vue'
import UiSegmented from '../../../../app/src/ui/UiSegmented.vue'
import './ui-next.css'

const props = defineProps({
  variant: { type: String, required: true },
  embedded: Boolean,
})

const appearance = ref('dark')
const density = ref('compact')
const appearances = [
  { value: 'dark', label: 'Dark', icon: 'moon', iconOnly: true },
  { value: 'light', label: 'Light', icon: 'sun', iconOnly: true },
]
const densities = [
  { value: 'compact', label: 'Compact' },
  { value: 'standard', label: 'Standard' },
]
const composites = {
  foundation: defineAsyncComponent(() => import('./FoundationDemo.vue')),
  precision: defineAsyncComponent(() => import('./PrecisionDemo.vue')),
  workspace: defineAsyncComponent(() => import('./WorkspaceDemo.vue')),
  cameras: defineAsyncComponent(() => import('./CameraManagerDemo.vue')),
}
const mixedWidgets = defineAsyncComponent(() => import('./MixedSpecimens.vue'))
const widgets = defineAsyncComponent(() => import('./WidgetDemo.vue'))
const precisionWidgets = defineAsyncComponent(() => import('./PrecisionSpecimens.vue'))
const formWidgets = defineAsyncComponent(() => import('./FormSpecimens.vue'))
const frameWidgets = defineAsyncComponent(() => import('./FrameSpecimens.vue'))
const positionWidgets = defineAsyncComponent(() => import('./PositionSpecimens.vue'))
const positionStudy = defineAsyncComponent(() => import('./PositionStudy.vue'))
const historyStudy = defineAsyncComponent(() => import('./HistorySpecimen.vue'))
const timingStudy = defineAsyncComponent(() => import('./TimingEditor.vue'))
function specimensFor(variant) {
  if (composites[variant]) return composites[variant]
  if (variant === 'mixed') return mixedWidgets
  if (variant === 'frames') return frameWidgets
  if (variant === 'position') return positionWidgets
  if (variant === 'position-study') return positionStudy
  if (variant === 'history-study') return historyStudy
  if (variant === 'timing-study') return timingStudy
  if (['numeric', 'sliders', 'dials', 'timing'].includes(variant)) return precisionWidgets
  if (['fields', 'selects', 'status'].includes(variant)) return formWidgets
  return widgets
}
const demo = computed(() => props.variant === 'catalog' ? null : specimensFor(props.variant))
</script>

<template>
  <component v-if="embedded" :is="demo" :variant="variant" />
  <section v-else class="ui-next ui-controls" :data-demo="variant" :data-appearance="appearance" :data-density="density"
    :aria-label="composites[variant] ? 'Application demo' : 'Component examples'">
    <div class="demo-settings">
      <UiSegmented v-model="density" label="Demo density" :options="densities" />
      <UiSegmented v-model="appearance" label="Demo appearance" :options="appearances" />
    </div>
    <slot v-if="variant === 'catalog'" />
    <div v-else class="demo-content">
      <component :is="demo" />
    </div>
  </section>
</template>

<style scoped>
.ui-next { inline-size: min(100%, var(--demo-width, 510px)); }
.ui-next[data-demo="foundation"] { --demo-width: 700px; }
.ui-next[data-demo="precision"] { --demo-width: 720px; }
.ui-next[data-demo="cameras"] { --demo-width: 545px; }
.ui-next[data-demo="workspace"] { --demo-width: 900px; }
.ui-next[data-demo="position-study"] { --demo-width: 700px; }
.ui-next:is([data-demo="history-study"], [data-demo="timing-study"]) { --demo-width: 700px; }
.ui-next:is([data-demo="history-study"], [data-demo="timing-study"]) .demo-content { padding: 8px 12px; }
.ui-next[data-demo="catalog"] {
  --demo-width: 1040px;
  container-type: inline-size;
  color: var(--vp-c-text-1);
}
.demo-settings {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
  margin-bottom: 8px;
  color: var(--ui-text);
}
.ui-next:not([data-demo="catalog"]) .demo-settings { justify-content: flex-end; }
.demo-content { background: var(--ui-bg); }
:deep(.catalog-row + h2),
:deep(p + h2) {
  margin-top: 32px;
  padding-top: 18px;
}
:deep(.catalog-row) {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  align-items: start;
  gap: 16px;
}
:deep(.catalog-specimens) {
  container-type: inline-size;
  min-inline-size: 0;
  padding: 10px 12px;
  background: var(--ui-bg);
  color: var(--ui-text);
}
:deep(.catalog-notes) {
  min-inline-size: 0;
  color: var(--vp-c-text-1);
  font-size: 14px;
}
:deep(.catalog-notes p),
:deep(.catalog-notes li) { line-height: 1.55; }
:deep(.catalog-notes > :first-child) { margin-top: 0; }
:deep(.catalog-notes > :last-child) { margin-bottom: 0; }
@container (min-width: 650px) {
  :deep(.catalog-row) {
    grid-template-columns: minmax(0, 1.08fr) minmax(0, 1fr);
    gap: 24px;
  }
}
</style>
