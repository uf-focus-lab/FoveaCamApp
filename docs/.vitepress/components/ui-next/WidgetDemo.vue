<script setup>
import { onBeforeUnmount, ref } from 'vue'
import UiButton from '../../../../app/src/ui/UiButton.vue'
import UiSegmented from '../../../../app/src/ui/UiSegmented.vue'
import UiSelect from '../../../../app/src/ui/UiSelect.vue'
import UiToggle from '../../../../app/src/ui/UiToggle.vue'

defineProps({ variant: { type: String, required: true } })

const command = ref('')
const showingDetails = ref(true)
const pending = ref(true)
const saved = ref(false)
let timer
function finishSave() {
  clearTimeout(timer)
  pending.value = false
  saved.value = true
}
function save() {
  pending.value = true
  saved.value = false
  timer = setTimeout(finishSave, 900)
}
onBeforeUnmount(() => clearTimeout(timer))

const overlay = ref(true)
const grid = ref(false)
const locked = ref(true)

const layout = ref('grid')
const preview = ref('grid')
const inspectorLayout = ref('grid')
const decoder = ref(null)
const decoderOptions = [
  { value: 'pixels', label: 'Pixels' },
  { value: 'checker', label: 'Checker' },
]
const layouts = [
  { value: 'grid', label: 'Grid' },
  { value: 'list', label: 'List' },
]
const layoutsWithLabels = [
  { value: 'grid', label: 'Grid', icon: 'grid' },
  { value: 'list', label: 'List', icon: 'list' },
]
const layoutIcons = layoutsWithLabels.map(option => ({ ...option, iconOnly: true }))
const pixelFormat = ref('BayerRG8')
const pixelFormats = ['BayerRG8', 'BayerRG12p', 'Mono8'].map(value => ({ value, label: value }))
const sourceOptions = [
  { value: 'live', label: 'Live' },
  { value: 'replay', label: 'Replay', disabled: true },
]

</script>

<template>
  <div class="specimens">
    <template v-if="variant === 'buttons'">
      <div class="specimen-row"><span>Default action</span>
        <UiButton @click="command = 'Profile reloaded'">Reload</UiButton>
      </div>
      <div class="specimen-row"><span>Primary action</span>
        <UiButton variant="primary" @click="command = 'Profile applied'">Apply</UiButton>
      </div>
      <div class="specimen-row"><span>Destructive action</span>
        <UiButton variant="danger" @click="command = 'Sample profile removed'">Remove sample</UiButton>
      </div>
      <div class="specimen-row"><span>Quiet action</span>
        <UiButton variant="quiet" @click="command = 'Profile dismissed'">Dismiss</UiButton>
      </div>
      <div class="specimen-row"><span>Icon-only action</span>
        <UiButton icon="refresh" title="Refresh device list" aria-label="Refresh device list"
          @click="command = 'Device list refreshed'" />
      </div>
      <div class="specimen-row"><span>Persistent toggle</span>
        <UiButton icon="info" :pressed="showingDetails" @click="showingDetails = !showingDetails">Details</UiButton>
        <span class="specimen-feedback" :style="{ visibility: showingDetails ? 'visible' : 'hidden' }">Device CAM-001</span>
      </div>
      <div class="specimen-row"><span>Pending command</span>
        <UiButton icon="check" :pending="pending" @click="save">Save sample</UiButton>
        <div class="specimen-feedback save-feedback">
          <UiButton :style="{ visibility: pending ? 'visible' : 'hidden' }" variant="quiet" @click="finishSave">Finish save</UiButton>
          <span v-if="saved" role="status">Saved</span>
        </div>
      </div>
      <div class="specimen-row"><span>Unavailable command</span>
        <UiButton disabled icon="play">Start scan</UiButton>
        <span class="specimen-feedback">No camera selected</span>
      </div>
      <div class="specimen-status" role="status">{{ command }}</div>
    </template>

    <template v-else-if="variant === 'switches'">
      <div class="specimen-row"><span>Frame-rate overlay</span>
        <UiToggle v-model="overlay" label="Frame-rate overlay" />
        <span class="specimen-feedback" aria-hidden="true">{{ overlay ? 'On' : 'Off' }}</span>
      </div>
      <div class="specimen-row"><span>Reference grid</span>
        <UiToggle v-model="grid" label="Reference grid" />
        <span class="specimen-feedback" aria-hidden="true">{{ grid ? 'On' : 'Off' }}</span>
      </div>
      <div class="specimen-row"><span>Hardware synchronization</span>
        <UiToggle v-model="locked" label="Hardware synchronization" disabled />
        <span class="specimen-feedback">On · Controller managed</span>
      </div>
    </template>

    <template v-else-if="variant === 'segments'">
      <div class="specimen-row"><span>Text choices</span>
        <UiSegmented v-model="layout" label="Camera layout" :options="layouts" />
      </div>
      <div class="specimen-row"><span>Icon and text choices</span>
        <UiSegmented v-model="preview" label="Preview layout" :options="layoutsWithLabels" />
      </div>
      <div class="specimen-row"><span>Icon-only choices</span>
        <UiSegmented v-model="inspectorLayout" label="Inspector layout" :options="layoutIcons" />
      </div>
      <div class="specimen-row"><span>Clearable choice</span>
        <UiSegmented v-model="decoder" label="Decoder mode" :options="decoderOptions" allow-empty />
        <span class="specimen-feedback" role="status">{{ decoder ? 'Active' : 'Off' }}</span>
      </div>
      <div class="specimen-row"><span>Unavailable choice</span>
        <UiSegmented model-value="live" label="Frame source" :options="sourceOptions" />
        <span class="specimen-feedback">No saved replay</span>
      </div>
      <div class="specimen-row"><span>Longer or open list</span>
        <UiSelect v-model="pixelFormat" label="Pixel format" :options="pixelFormats" />
      </div>
      <div class="specimen-row"><span>Unavailable list</span>
        <UiSelect model-value="BayerRG8" label="Pixel format" :options="pixelFormats" disabled title="The camera records" />
      </div>
    </template>
  </div>
</template>

<style scoped>
.specimens {
  container-type: inline-size;
  display: grid;
  row-gap: var(--ui-row-gap);
}
.specimen-row {
  display: grid;
  grid-template-columns: minmax(120px, 165px) minmax(0, max-content) minmax(0, 1fr);
  align-items: center;
  gap: 8px 12px;
  min-height: var(--ui-control-height);
}
.specimen-feedback, .specimen-status { color: var(--ui-muted); font-size: 12px; }
.specimen-status { min-block-size: 1.4em; }
.save-feedback { display: inline-grid; align-items: center; justify-items: start; }
.save-feedback > * { grid-area: 1 / 1; }
@container (max-width: 365px) {
  .specimen-row { grid-template-columns: minmax(100px, 1fr) minmax(0, max-content); }
  .specimen-feedback:not(:empty) { grid-column: 1 / -1; }
}
</style>
