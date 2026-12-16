<script setup>
import { computed, onBeforeUnmount, ref, useId } from 'vue'
import UiButton from '../../../../app/src/ui/UiButton.vue'
import UiSelect from './UiSelect.vue'
import UiStatus from './UiStatus.vue'
import UiTextField from './UiTextField.vue'

defineProps({ variant: { type: String, required: true } })

const id = useId()
const profile = ref('North bench')
const draft = ref('North/bench')
const serial = ref('CAM-001')
const port = ref('USB 3')
const duration = ref('2.5')
const angle = ref('90')
const angleUnit = ref('deg')
const fieldError = computed(() => {
  if (!draft.value.trim()) return 'Enter a profile name.'
  return /^[a-z0-9 _-]+$/i.test(draft.value) ? '' : 'Use letters, numbers, spaces, hyphens, or underscores.'
})

const pixelFormats = [
  { value: 'mono8', label: 'Mono 8' },
  { value: 'mono12', label: 'Mono 12' },
]
const triggerSources = [
  { value: 'internal', label: 'Internal clock' },
  { value: 'external', label: 'External trigger' },
]
const unavailableSource = [
  triggerSources[0],
  { ...triggerSources[1], label: 'External trigger (unavailable)', disabled: true },
  { value: 'software', label: 'Software trigger' },
]
const pixelFormat = ref('mono8')
const newTrigger = ref('')
const availableTrigger = ref('internal')
const disconnectedTrigger = ref('external')
const mixedFormat = ref('')

const currentProfile = ref('North bench')
const dirtyProfile = ref('North bench v2')
const dirtyState = computed(() => dirtyProfile.value === currentProfile.value ? 'current' : 'dirty')
const pendingState = ref('pending')
const failedState = ref('error')
let retryTimer

function retry() {
  failedState.value = 'pending'
  retryTimer = setTimeout(() => { failedState.value = 'current' }, 700)
}

onBeforeUnmount(() => clearTimeout(retryTimer))
</script>

<template>
  <div class="form-specimens">
    <template v-if="variant === 'fields'">
      <div class="form-specimen">
        <label :for="id + '-profile'">Profile name</label>
        <UiTextField :id="id + '-profile'" v-model="profile" maxlength="32" />
      </div>
      <div class="form-specimen">
        <label :for="id + '-duration'">Duration</label>
        <UiTextField :id="id + '-duration'" v-model="duration" inputmode="decimal" unit="ms" />
      </div>
      <div class="form-specimen">
        <label :for="id + '-angle'">Angle</label>
        <UiTextField :id="id + '-angle'" v-model="angle" v-model:unit="angleUnit" variant="invisible"
          inputmode="decimal" swappable-unit />
      </div>
      <div class="form-specimen">
        <label :for="id + '-draft'">Profile name to validate</label>
        <UiTextField :id="id + '-draft'" v-model="draft" maxlength="32" required
          :validation-message="fieldError" />
      </div>
      <div class="form-specimen">
        <label :for="id + '-serial'">Device serial</label>
        <UiTextField :id="id + '-serial'" v-model="serial" readonly class="serial"
          :aria-describedby="id + '-readonly'" />
        <span :id="id + '-readonly'" class="specimen-note">Read-only</span>
      </div>
      <div class="form-specimen">
        <label :for="id + '-port'">Transport port</label>
        <UiTextField :id="id + '-port'" v-model="port" disabled :aria-describedby="id + '-offline'" />
        <span :id="id + '-offline'" class="specimen-note">Camera offline</span>
      </div>
    </template>

    <template v-else-if="variant === 'selects'">
      <div class="form-specimen">
        <label :for="id + '-format'">Pixel format</label>
        <UiSelect :id="id + '-format'" v-model="pixelFormat" :options="pixelFormats" />
      </div>
      <div class="form-specimen">
        <label :for="id + '-new-trigger'">New trigger source</label>
        <UiSelect :id="id + '-new-trigger'" v-model="newTrigger" :options="triggerSources"
          placeholder="Choose a source" required />
      </div>
      <div class="form-specimen">
        <label :for="id + '-available-trigger'">Available trigger sources</label>
        <UiSelect :id="id + '-available-trigger'" v-model="availableTrigger" :options="unavailableSource" />
      </div>
      <div class="form-specimen">
        <label :for="id + '-offline-trigger'">Offline trigger source</label>
        <UiSelect :id="id + '-offline-trigger'" v-model="disconnectedTrigger" :options="triggerSources" disabled />
      </div>
      <div class="form-specimen">
        <label :for="id + '-mixed-formats'">Format for selected cameras</label>
        <UiSelect :id="id + '-mixed-formats'" v-model="mixedFormat" :options="pixelFormats"
          placeholder="Mixed formats" />
      </div>
    </template>

    <template v-else-if="variant === 'status'">
      <div class="form-specimen">
        <span>Saved profile</span>
        <UiStatus state="current" />
      </div>
      <div class="form-specimen">
        <label :for="id + '-dirty'">Profile draft</label>
        <UiTextField :id="id + '-dirty'" v-model="dirtyProfile" maxlength="32" />
        <UiStatus :state="dirtyState" />
      </div>
      <div class="form-specimen">
        <span>Save in progress</span>
        <UiStatus :state="pendingState" />
        <UiButton @click="pendingState = pendingState === 'pending' ? 'current' : 'pending'">
          Toggle demo save
        </UiButton>
      </div>
      <div class="form-specimen">
        <span>Failed save</span>
        <UiStatus :state="failedState" />
        <UiButton :pending="failedState === 'pending'" :disabled="failedState === 'current'" @click="retry">
          Retry
        </UiButton>
      </div>
    </template>
  </div>
</template>

<style scoped>
.form-specimens {
  display: grid;
  width: fit-content;
  max-width: 100%;
  grid-template-columns: minmax(0, max-content) minmax(0, max-content) minmax(0, max-content);
  row-gap: var(--ui-row-gap);
}
.form-specimen {
  grid-column: 1 / -1;
  display: grid;
  grid-template-columns: subgrid;
  align-items: center;
  justify-items: start;
  gap: 6px 12px;
  min-height: var(--ui-control-height);
}
.form-specimen .ui-textfield:not([data-variant='invisible']) {
  width: 135px;
}
.form-specimen .ui-textfield {
  max-width: 100%;
}
.form-specimen .serial { font-family: var(--ui-mono); }
.specimen-note { font-size: 12px; color: var(--ui-muted); }
@container (max-width: 365px) {
  .form-specimens { grid-template-columns: minmax(0, max-content) minmax(0, max-content); }
  .form-specimen > :nth-child(3):not(:empty) { grid-column: 1 / -1; }
}
</style>
