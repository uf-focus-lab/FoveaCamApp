<script setup>
import { computed, onBeforeUnmount, reactive, ref, useId } from 'vue'
import UiButton from '../../../../app/src/ui/UiButton.vue'
import UiIcon from '../../../../app/src/ui/UiIcon.vue'
import UiSegmented from '../../../../app/src/ui/UiSegmented.vue'
import UiTextField from './UiTextField.vue'
import UiToggle from '../../../../app/src/ui/UiToggle.vue'

const defaults = { view: 'grid', overlay: true, profile: 'Bench' }
const views = [
  { value: 'grid', label: 'Grid', icon: 'grid' },
  { value: 'list', label: 'List', icon: 'list' },
]

const id = useId()
const settings = reactive({ ...defaults })
const saved = reactive({ ...defaults })
const inspecting = ref(false)
const pending = ref(false)
const feedback = ref('')
const sensors = [
  { side: 'Left camera', id: 'CAM-001', frameRate: '59.98' },
  { side: 'Right camera', id: 'CAM-002', frameRate: '60.01' },
]

const profile = computed(() => settings.profile.trim())
const invalid = computed(() => !profile.value)
const changed = computed(() => (
  settings.view !== saved.view || settings.overlay !== saved.overlay || profile.value !== saved.profile
))
const status = computed(() => invalid.value ? 'Fix profile name' : pending.value ? 'Applying changes…'
  : changed.value ? 'Unsaved changes' : feedback.value || 'All changes saved')

let timer
function apply() {
  if (invalid.value || pending.value || !changed.value) return
  pending.value = true
  timer = setTimeout(() => {
    Object.assign(saved, settings, { profile: profile.value })
    settings.profile = saved.profile
    pending.value = false
    feedback.value = 'Profile saved'
  }, 650)
}

function revert() {
  Object.assign(settings, saved)
  feedback.value = 'Changes reverted'
}

onBeforeUnmount(() => clearTimeout(timer))
</script>

<template>
  <div class="foundation">
    <div class="foundation-titlebar">
      <UiIcon name="sliders" :size="16" />
      <strong>Display settings</strong>
      <UiButton variant="quiet" icon="info" aria-label="Show device details" title="Show device details"
        :pressed="inspecting" @click="inspecting = !inspecting" />
    </div>

    <div class="foundation-layout">
      <div class="preferences" role="group" aria-label="Display preferences">
        <div class="preference">
          <span>Camera layout</span>
          <UiSegmented v-model="settings.view" label="Camera layout"
            :options="views.map(option => ({ ...option, disabled: pending }))" />
        </div>
        <div class="preference">
          <span>Frame-rate overlay</span>
          <div class="toggle-value">
            <span class="secondary" aria-hidden="true">{{ settings.overlay ? 'On' : 'Off' }}</span>
            <UiToggle v-model="settings.overlay" label="Frame-rate overlay" :disabled="pending" />
          </div>
        </div>
        <div class="preference profile">
          <label :for="id + '-profile'">Profile name</label>
          <UiTextField :id="id + '-profile'" v-model="settings.profile" maxlength="24" :readonly="pending"
            :validation-message="invalid ? 'Enter a profile name.' : ''"
            @keydown.enter="apply" />
        </div>
        <div class="preference">
          <span class="secondary">Output resolution</span>
          <span class="readonly" aria-label="Output resolution, 640 by 480 pixels, read only">
            <UiIcon name="lock" /> 640 × 480 px
          </span>
        </div>
      </div>

      <div class="preview" aria-label="Preview">
        <div class="preview-header"><span>Preview</span><span class="secondary">{{ profile || 'Untitled' }}</span></div>
        <div class="sensors" :data-view="settings.view">
          <div v-for="sensor in sensors" :key="sensor.id" class="sensor">
            <span class="camera-icon"><UiIcon name="camera" :size="17" /></span>
            <div class="camera-data">
              <strong>{{ sensor.side }}</strong>
              <span v-if="settings.overlay" class="secondary">{{ sensor.frameRate }} fps</span>
            </div>
          </div>
        </div>
        <div v-if="inspecting" class="device-details">
          <span v-for="sensor in sensors" :key="sensor.id">{{ sensor.side }} <strong>{{ sensor.id }}</strong></span>
        </div>
      </div>
    </div>

    <div class="foundation-footer">
      <span class="foundation-status" :class="{ 'status-error': invalid, 'status-dirty': changed }" role="status">
        <UiIcon :name="invalid ? 'warning' : changed ? 'info' : 'check'" />
        {{ status }}
      </span>
      <div class="foundation-actions">
        <UiButton icon="reset" :disabled="(!changed && !invalid) || pending" @click="revert">Revert</UiButton>
        <UiButton variant="primary" icon="check" :disabled="invalid || (!changed && !pending)"
          :pending="pending" @click="apply">Apply</UiButton>
      </div>
    </div>
  </div>
</template>

<style scoped>
.foundation { container-type: inline-size; }
.foundation-titlebar,
.foundation-footer,
.preference,
.toggle-value,
.preview-header,
.foundation-status,
.foundation-actions {
  display: flex;
  align-items: center;
}
.foundation-titlebar {
  gap: 8px;
  padding: 7px 12px;
  border-bottom: 1px solid var(--ui-divider);
}
.foundation-titlebar > svg { color: var(--ui-muted); }
.foundation-titlebar > strong { flex: 1; }
.foundation-layout {
  display: grid;
  grid-template-columns: minmax(0, 1.08fr) minmax(0, 1fr);
  gap: 0;
}
.preferences, .preview {
  padding-inline: 12px;
}
.preferences { border-inline-end: 1px solid var(--ui-border); }
.preference {
  justify-content: space-between;
  min-height: var(--ui-row-height);
  gap: 9px;
}
.preference + .preference { border-top: 1px solid var(--ui-divider); }
.toggle-value { gap: 6px; }
.profile { flex-wrap: wrap; align-content: center; row-gap: 4px; }
.profile .ui-textfield { width: min(43%, 136px); }
.secondary, .readonly { color: var(--ui-muted); }
.readonly { display: inline-flex; align-items: center; gap: 5px; white-space: nowrap; }
.preview {
  padding: 10px;
  display: flex;
  flex-direction: column;
}
.preview-header { justify-content: space-between; gap: 8px; margin-bottom: 8px; }
.preview-header .secondary { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sensors {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0;
  flex: 1;
  min-height: 111px;
}
.sensors[data-view="list"] { grid-template-columns: 1fr; }
.sensor {
  display: flex;
  justify-content: center;
  align-items: center;
  flex-direction: column;
  gap: 7px;
  padding: 7px;
  border-top: 1px solid var(--ui-divider);
}
.sensors[data-view="grid"] .sensor + .sensor { border-inline-start: 1px solid var(--ui-divider); }
.sensors[data-view="list"] .sensor { flex-direction: row; justify-content: flex-start; }
.camera-icon { display: flex; color: var(--ui-accent); }
.camera-data { display: grid; grid-template-rows: auto 17px; text-align: center; font-size: 12px; }
.sensors[data-view="list"] .camera-data {
  flex: 1;
  grid-template: 1fr / 1fr auto;
  gap: 8px;
  text-align: left;
}
.device-details {
  display: grid;
  margin-top: 7px;
  color: var(--ui-muted);
  font-size: 11px;
}
.device-details span { display: flex; justify-content: space-between; gap: 4px; }
.foundation-footer {
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 7px;
  min-height: 45px;
  padding: 7px 12px;
  border-top: 1px solid var(--ui-border);
}
.foundation-actions, .foundation-status { gap: 6px; }
.foundation-status { min-width: 0; color: var(--ui-success); font-size: 12px; }
.foundation-status.status-dirty { color: var(--ui-muted); }
.foundation-status.status-error { color: var(--ui-danger); }
@container (max-width: 600px) {
  .foundation-layout { grid-template-columns: minmax(0, 1fr); }
  .preferences { border-inline-end: 0; border-bottom: 1px solid var(--ui-border); }
}
</style>
