<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, reactive, ref } from 'vue'
import UiButton from '../../../../app/src/ui/UiButton.vue'
import UiIcon from '../../../../app/src/ui/UiIcon.vue'

const roles = ['Unassigned', 'Fovea left', 'Fovea right', 'Wide angle'] as const
type Role = typeof roles[number]
type Camera = {
  serial: string
  role: Role
  model: string
  gain: number
  exposure: number
  exposureMode: string
  format: string
  connected: boolean
}
const cameras = reactive<Camera[]>([
  { serial: '24170819', role: 'Fovea left', model: 'acA720-520um', gain: 2, exposure: 1200, exposureMode: 'Manual', format: 'Mono8', connected: true },
  { serial: '24170824', role: 'Fovea right', model: 'acA720-520um', gain: 2, exposure: 1200, exposureMode: 'Manual', format: 'Mono8', connected: true },
  { serial: '25208417', role: 'Wide angle', model: 'acA1920-155um', gain: 0, exposure: 2400, exposureMode: 'Manual', format: 'Mono8', connected: false },
])
const pair = computed(() => {
  const left = cameras.find(camera => camera.connected && camera.role === 'Fovea left')
  const right = cameras.find(camera => camera.connected && camera.role === 'Fovea right')
  return left && right ? [left, right] : null
})
const selected = ref('pair')
const pairSource = ref<HTMLButtonElement>()
const targets = computed(() => {
  if (selected.value === 'pair') return pair.value || []
  const camera = cameras.find(camera => camera.serial === selected.value)
  return camera ? [camera] : []
})
const current = computed(() => targets.value[0])
const isPairMember = computed(() => selected.value !== 'pair' && pair.value?.includes(current.value))
const refreshing = ref(false)
const status = ref('')
let timer: ReturnType<typeof setTimeout> | undefined

function select(target: string) {
  selected.value = target
  status.value = ''
}

async function openPair() {
  select('pair')
  await nextTick()
  pairSource.value?.focus()
}

function refresh() {
  refreshing.value = true
  status.value = 'Discovering sample cameras…'
  timer = setTimeout(() => {
    cameras[2].connected = true
    refreshing.value = false
    status.value = 'Refresh complete. 3 sample cameras available.'
  }, 650)
}

function roleTaken(role: Role) {
  return role !== 'Unassigned' && cameras.some(camera => camera !== current.value && camera.role === role)
}

function setRole(event: Event) {
  if (!current.value) return
  current.value.role = (event.target as HTMLSelectElement).value as Role
  status.value = 'Sample role updated.'
}

function setFormat(event: Event) {
  const format = (event.target as HTMLSelectElement).value
  for (const camera of targets.value) camera.format = format
  status.value = 'Sample pixel format updated.'
}

function setExposureMode(event: Event) {
  const mode = (event.target as HTMLSelectElement).value
  for (const camera of targets.value) camera.exposureMode = mode
  status.value = 'Sample exposure mode updated.'
}

function setValue(key: 'exposure' | 'gain', event: Event) {
  const input = event.target as HTMLInputElement
  if (!input.validity.valid || !Number.isFinite(input.valueAsNumber)) {
    input.value = String(sharedValue(key))
    status.value = 'Enter a value within the field’s range.'
    return
  }
  for (const camera of targets.value) camera[key] = input.valueAsNumber
  status.value = key === 'exposure' ? 'Sample exposure updated.' : 'Sample gain updated.'
}

function sharedValue(key: 'exposure' | 'gain' | 'exposureMode' | 'format') {
  const value = current.value[key]
  return targets.value.every(camera => camera[key] === value) ? value : ''
}

onBeforeUnmount(() => clearTimeout(timer))
</script>

<template>
  <section class="camera-demo" aria-label="Manage Cameras example">
    <header class="camera-toolbar">
      <span class="camera-title"><UiIcon name="camera" /> Manage Cameras</span>
      <UiButton class="camera-refresh" icon="refresh" :pending="refreshing" @click="refresh">
        {{ refreshing ? 'Refreshing…' : 'Refresh' }}
      </UiButton>
    </header>

    <div class="camera-layout">
      <nav class="camera-source-list" aria-label="Sample camera inventory">
        <div class="camera-list-caption">Sources <span>{{ cameras.length }} cameras</span></div>
        <button v-if="pair" ref="pairSource" class="camera-source" type="button" :aria-pressed="selected === 'pair'" @click="select('pair')">
          <UiIcon name="link" />
          <span><strong>Fovea pair</strong><small>Shared settings</small></span>
          <UiIcon name="chevron-right" />
        </button>
        <button
          v-for="camera in cameras"
          :key="camera.serial"
          class="camera-source"
          type="button"
          :aria-pressed="selected === camera.serial"
          @click="select(camera.serial)"
        >
          <UiIcon name="camera" />
          <span>
            <span class="camera-source-name">
              <strong>{{ camera.role }}</strong>
              <small v-if="!camera.connected" class="camera-offline">Offline</small>
            </span>
            <small>{{ camera.serial }}</small>
          </span>
          <UiIcon name="chevron-right" />
        </button>
      </nav>

      <section class="camera-inspector" aria-label="Camera settings">
        <template v-if="current">
          <div class="camera-heading">
            <strong>{{ selected === 'pair' ? 'Fovea pair' : current.role }}</strong>
            <span>{{ selected === 'pair' ? '2 sample cameras' : current.model }}</span>
          </div>
          <div v-if="!current.connected" class="camera-unavailable">
            <UiIcon name="warning" />
            <div><strong>Sample camera unavailable</strong><small>Refresh to discover the wide-angle sample.</small></div>
          </div>
          <template v-else>
            <label v-if="selected !== 'pair'" class="camera-field">
              Role
              <span class="camera-select">
                <select :value="current.role" @change="setRole">
                  <option v-for="role in roles" :key="role" :disabled="roleTaken(role)">{{ role }}</option>
                </select>
                <UiIcon name="chevron-down" />
              </span>
            </label>
            <div v-if="isPairMember" class="camera-pair-note">
              Shared controls
              <UiButton variant="quiet" icon="link" @click="openPair">Open fovea pair</UiButton>
            </div>
            <fieldset :disabled="isPairMember">
              <label class="camera-field">
                Pixel format
                <span class="camera-select">
                  <select :value="sharedValue('format')" @change="setFormat">
                    <option value="" disabled>Mixed values</option>
                    <option>Mono8</option>
                    <option>Mono12</option>
                  </select>
                  <UiIcon name="chevron-down" />
                </span>
              </label>
              <label class="camera-field">
                Exposure mode
                <span class="camera-select">
                  <select :value="sharedValue('exposureMode')" @change="setExposureMode">
                    <option value="" disabled>Mixed values</option>
                    <option>Manual</option>
                    <option>Auto (continuous)</option>
                  </select>
                  <UiIcon name="chevron-down" />
                </span>
              </label>
              <label class="camera-field">
                Exposure
                <span class="camera-input"><input type="number" min="100" max="20000" step="100" :value="sharedValue('exposure')" :disabled="sharedValue('exposureMode') !== 'Manual'" :placeholder="sharedValue('exposureMode') === 'Manual' ? 'Mixed' : ''" aria-label="Exposure in microseconds" @change="setValue('exposure', $event)" /><span>µs</span></span>
              </label>
              <label class="camera-field">
                Gain
                <span class="camera-input"><input type="number" min="0" max="24" step="0.5" :value="sharedValue('gain')" placeholder="Mixed" aria-label="Gain in decibels" @change="setValue('gain', $event)" /><span>dB</span></span>
              </label>
            </fieldset>
          </template>
        </template>
      </section>
    </div>

    <footer class="camera-status"><span role="status">{{ status || `${cameras.filter(camera => camera.connected).length} of ${cameras.length} sample cameras available` }}</span></footer>
  </section>
</template>

<style scoped>
.camera-demo { container-type: inline-size; color: var(--ui-text); font-size: 13px; line-height: 1.35; }
.camera-toolbar { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; min-height: 44px; padding: 7px 10px; border-bottom: 1px solid var(--ui-border); }
.camera-title { display: inline-flex; gap: 7px; align-items: center; font-weight: 650; }
.camera-title svg, .camera-source svg { color: var(--ui-muted); }
.camera-refresh { margin-left: auto; }
.camera-layout { display: grid; grid-template-columns: minmax(140px, 31%) minmax(0, 1fr); }
.camera-source-list { padding: 6px; border-right: 1px solid var(--ui-border); }
.camera-list-caption { display: flex; justify-content: space-between; margin: 2px 7px 6px; color: var(--ui-muted); font-size: 11px; }
.camera-source { border: 1px solid transparent; border-radius: var(--ui-radius); display: grid; align-items: center; grid-template-columns: 14px minmax(0, 1fr) 12px; gap: 6px; padding: 3px 5px; width: 100%; min-height: calc(var(--ui-control-height) + 7px); text-align: left; cursor: pointer; }
.camera-source + .camera-source { margin-top: 1px; }
.camera-source:hover { background: var(--ui-hover); }
.camera-source[aria-pressed="true"] { border-color: color-mix(in srgb, var(--ui-accent) 32%, var(--ui-border)); background: var(--ui-selected); }
.camera-source[aria-pressed="true"] svg:first-child { color: var(--ui-accent); }
.camera-source[aria-pressed="false"] svg:last-child { visibility: hidden; }
.camera-source:focus-visible, .camera-field select:focus-visible, .camera-input:focus-within { outline: 2px solid var(--ui-focus); outline-offset: 1px; }
.camera-source strong, .camera-source small { display: block; }
.camera-source strong { font-size: 12px; }
.camera-source small, .camera-unavailable small { color: var(--ui-muted); font-size: 11px; }
.camera-source-name { display: flex; align-items: baseline; gap: 5px; }
.camera-source-name strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.camera-source .camera-offline { color: var(--ui-warning); }
.camera-inspector { padding: 0 10px 4px; }
.camera-heading { min-height: 32px; display: flex; align-items: center; gap: 9px; font-size: 13px; }
.camera-heading span { color: var(--ui-muted); font-size: 11px; }
.camera-field { min-height: calc(var(--ui-control-height) + 5px); display: grid; grid-template-columns: minmax(95px, .78fr) minmax(0, 1fr); gap: 8px; align-items: center; border-top: 1px solid var(--ui-divider); font-size: 12px; }
.camera-inspector fieldset { min-inline-size: 0; margin: 0; padding: 0; border: 0; }
.camera-pair-note { min-height: calc(var(--ui-control-height) + 5px); display: flex; gap: 8px; align-items: center; border-top: 1px solid var(--ui-divider); color: var(--ui-muted); font-size: 11px; }
.camera-field select { min-width: 0; width: 100%; height: var(--ui-control-height); padding: 0 6px; border: 1px solid var(--ui-border); border-radius: var(--ui-radius); background: var(--ui-surface); color: var(--ui-text); font: inherit; }
.camera-select { position: relative; min-width: 0; }
.camera-select select { appearance: none; padding-inline-end: 23px; }
.camera-select svg { position: absolute; inset-inline-end: 5px; top: 50%; transform: translateY(-50%); pointer-events: none; color: var(--ui-muted); }
.camera-input input { width: 100%; min-width: 0; background: transparent; color: var(--ui-text); font-family: var(--ui-mono); font-variant-numeric: tabular-nums; text-align: right; }
.camera-input input:focus-visible { outline: none; }
.camera-field select:disabled, .camera-input:has(input:disabled) { opacity: .55; }
.camera-input { display: grid; grid-template-columns: minmax(0, 1fr) 22px; align-items: center; gap: 6px; min-height: var(--ui-control-height); padding: 0 7px; border: 1px solid var(--ui-border); border-radius: var(--ui-radius); background: var(--ui-bg); }
.camera-input span { color: var(--ui-muted); font-size: 11px; }
.camera-unavailable { display: flex; gap: 8px; align-items: start; padding: 12px 0; border-top: 1px solid var(--ui-divider); font-size: 12px; }
.camera-unavailable svg { color: var(--ui-warning); }
.camera-unavailable small { display: block; margin-top: 3px; }
.camera-status { padding: 6px 10px; min-height: 31px; display: flex; align-items: center; border-top: 1px solid var(--ui-border); color: var(--ui-muted); font-size: 11px; }
@container (max-width: 430px) {
  .camera-layout { grid-template-columns: 1fr; }
  .camera-source-list { border-right: 0; border-bottom: 1px solid var(--ui-border); display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 2px 4px; }
  .camera-list-caption { grid-column: 1 / -1; margin-bottom: 0; }
  .camera-source + .camera-source { margin-top: 0; }
}
</style>
