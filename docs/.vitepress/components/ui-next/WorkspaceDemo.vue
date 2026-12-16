<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref } from 'vue'
import UiButton from '../../../../app/src/ui/UiButton.vue'
import UiIcon from '../../../../app/src/ui/UiIcon.vue'
import UiSegmented from '../../../../app/src/ui/UiSegmented.vue'
import UiSlider from './UiSlider.vue'
import UiToggle from '../../../../app/src/ui/UiToggle.vue'

const eyes = ['L', 'R'] as const
type Eye = typeof eyes[number]
const labels = { L: 'Left', R: 'Right' }
const amplitude = reactive({ L: 5.4, R: 4.8 })
const decoder = reactive<Record<Eye, string | null>>({ L: 'pixels', R: null })
const decoderOptions = [
  { value: 'pixels', label: 'Pixels' },
  { value: 'checker', label: 'Checker' },
]
const pattern = ref('ellipse')
const patternOptions = [
  { value: 'ellipse', label: 'Ellipse', icon: 'pattern-ellipse', iconOnly: true },
  { value: 'triangle', label: 'Triangle', icon: 'pattern-triangle', iconOnly: true },
  { value: 'saw', label: 'Sawtooth', icon: 'pattern-saw', iconOnly: true },
]
const linked = ref(false)
const lastEye = ref<Eye>('L')
const inspector = ref(true)
const completed = ref(false)
const phase = ref<'idle' | 'starting' | 'running' | 'stopping'>('idle')
const progress = ref(0)
let timer: ReturnType<typeof setInterval> | undefined

const status = computed(() => ({
  idle: completed.value ? 'Sample scan complete' : 'Ready to scan',
  starting: 'Preparing sample scan',
  running: 'Scanning sample frames',
  stopping: 'Stopping sample scan',
})[phase.value])

function scanPoint(eye: Eye) {
  const t = progress.value / 100
  const radius = amplitude[eye] * 9
  if (pattern.value === 'triangle') {
    const vertices = [[0, -1], [0.87, 0.5], [-0.87, 0.5], [0, -1]]
    const segment = Math.floor(t * 3)
    const fraction = t * 3 - segment
    return vertices[segment].map((start, i) =>
      radius * (start + fraction * (vertices[segment + 1][i] - start)),
    )
  }
  if (pattern.value === 'saw') {
    return [radius * (2 * (t * 4 % 1) - 1), radius * (2 * t - 1)]
  }
  return [radius * Math.cos(t * Math.PI * 2), radius * 0.8 * Math.sin(t * Math.PI * 2)]
}

function setLink(value: boolean) {
  linked.value = value
  if (value) amplitude.L = amplitude.R = amplitude[lastEye.value]
}

function setAmplitude(eye: Eye, value: number) {
  lastEye.value = eye
  if (linked.value) amplitude.L = amplitude.R = value
  else amplitude[eye] = value
}

function toggleScan() {
  if (phase.value === 'running') {
    clearInterval(timer)
    phase.value = 'stopping'
    timer = setTimeout(() => {
      phase.value = 'idle'
      progress.value = 0
    }, 380)
    return
  }
  if (phase.value !== 'idle') return
  completed.value = false
  phase.value = 'starting'
  progress.value = 0
  timer = setTimeout(() => {
    phase.value = 'running'
    timer = setInterval(() => {
      progress.value += 5
      if (progress.value < 100) return
      clearInterval(timer)
      phase.value = 'idle'
      completed.value = true
    }, 330)
  }, 480)
}

onBeforeUnmount(() => clearInterval(timer))

const flecks = Array.from({ length: 88 }, (_, i) => ({
  x: (i * 73.7 + Math.sin(i * 15) * 91 + 440) % 440,
  y: (i * 31.9 + Math.cos(i * 23) * 65 + 250) % 250,
  radius: 0.45 + i % 5 / 4,
}))
</script>

<template>
  <section class="mirror-demo" aria-label="MirrorLink example">
    <header class="mirror-toolbar">
      <span class="mirror-title"><UiIcon name="camera" /> MirrorLink</span>
      <div class="mirror-actions">
        <UiButton icon="inspector" :pressed="inspector" @click="inspector = !inspector">Inspector</UiButton>
        <UiButton
          :variant="phase === 'running' ? 'default' : 'primary'"
          :icon="phase === 'running' || phase === 'stopping' ? 'stop' : 'play'"
          :pending="phase === 'starting' || phase === 'stopping'"
          @click="toggleScan"
        >{{ phase === 'starting' ? 'Starting…' : phase === 'stopping' ? 'Stopping…' : phase === 'running' ? 'Stop scan' : 'Start scan' }}</UiButton>
      </div>
    </header>

    <div class="mirror-body" :class="{ 'with-inspector': inspector }">
      <div class="mirror-views">
        <section v-for="eye in eyes" :key="eye" class="mirror-eye" :aria-label="`${labels[eye]} fovea`">
          <div class="mirror-eye-header"><strong>{{ labels[eye] }} fovea</strong><span>Mono8</span></div>
          <div class="mirror-frame" :class="`decoder-${decoder[eye] ?? 'off'}`">
            <svg viewBox="0 0 440 250" role="img" :aria-label="`Synthetic ${labels[eye].toLowerCase()} camera frame, ${decoder[eye] ? decoder[eye] + ' decoder' : 'decoder off'}`">
              <rect width="440" height="250" fill="#000" />
              <g fill="#72808a" opacity=".38">
                <circle v-for="(fleck, i) in flecks" :key="i" :cx="fleck.x" :cy="fleck.y" :r="fleck.radius" />
              </g>
              <g :transform="`translate(${eye === 'L' ? 213 : 229} 122)`">
                <circle r="77" fill="#232930" />
                <circle r="68" fill="none" stroke="#3b444d" stroke-width="1.5" />
                <circle r="59" fill="none" stroke="#aeb6bd" stroke-width="8" stroke-dasharray="27 11 5 12 34 10 8 20 32 8 12 13 30 11 4 10 66 50" opacity=".65" />
                <circle r="48" fill="none" stroke="#717b84" stroke-width="2" />
                <circle r="34" fill="#161a1f" stroke="#3e464e" stroke-width="2" />
                <path d="M -11 0 H 11 M 0 -11 V 11" fill="none" stroke="#9ba5af" stroke-width="1" opacity=".8" />
                <g v-if="decoder[eye] === 'pixels'" fill="none" stroke="#7aafff" stroke-width="1.5">
                  <circle r="59" stroke-dasharray="2 7" />
                  <path d="M-85 -70v-15h15 M70-85h15v15 M85 70v15H70 M-70 85h-15V70" />
                </g>
                <g v-if="decoder[eye] === 'checker'" fill="none" stroke="#7aafff" stroke-width="1">
                  <rect x="-52" y="-52" width="104" height="104" />
                  <path d="M-26 -52V52 M0 -52V52 M26 -52V52 M-52 -26H52 M-52 0H52 M-52 26H52" />
                </g>
                <circle v-if="phase === 'running'" :cx="scanPoint(eye)[0]" :cy="scanPoint(eye)[1]" r="4" fill="#8cbdff" />
              </g>
            </svg>
          </div>
          <div class="mirror-eye-footer">
            <span>Decoder</span>
            <UiSegmented v-model="decoder[eye]" :options="decoderOptions" :label="`${labels[eye]} decoder`" allow-empty />
          </div>
        </section>
      </div>

      <aside v-if="inspector" class="mirror-inspector" aria-label="Scan inspector">
        <strong>Scan controls</strong>
        <div class="mirror-parameters">
          <span class="mirror-caption">Pattern</span>
          <UiSegmented v-model="pattern" :options="patternOptions" label="Scan pattern" />
        </div>
        <div class="mirror-link">
          <span aria-hidden="true">Link amplitudes</span>
          <UiToggle :model-value="linked" label="Link amplitudes" @update:model-value="setLink" />
        </div>
        <div class="mirror-ranges">
          <UiSlider v-for="eye in eyes" :key="eye" :model-value="amplitude[eye]"
            :label="`${labels[eye]} amplitude`" unit="°"
            :min="0" :max="10" :digits="1" :step="0.1" @update:model-value="setAmplitude(eye, $event)" />
        </div>
      </aside>
    </div>

    <footer class="mirror-status">
      <span role="status"><i :class="{ live: phase === 'running' }"></i>{{ status }}</span>
      <div v-if="phase === 'running'" class="mirror-progress">
        <progress :value="progress" max="100" aria-label="Sample scan progress" />
        <span>{{ progress }}%</span>
      </div>
      <span v-else>Sample frames</span>
    </footer>
  </section>
</template>

<style scoped>
.ui-next:not([data-appearance="light"]) .mirror-demo { --ui-bg: #0a0a0b; }
.mirror-demo { container-type: inline-size; color: var(--ui-text); font-size: 13px; line-height: 1.35; }
.mirror-toolbar, .mirror-eye-header, .mirror-eye-footer, .mirror-status { display: flex; align-items: center; gap: 8px; }
.mirror-toolbar { min-height: 44px; padding: 7px 10px; border-bottom: 1px solid var(--ui-border); flex-wrap: wrap; }
.mirror-title { display: inline-flex; align-items: center; gap: 7px; font-weight: 650; }
.mirror-title svg { color: var(--ui-muted); }
.mirror-actions { margin-left: auto; display: flex; gap: 5px; }
.mirror-body { display: grid; grid-template-columns: minmax(0, 1fr); }
.with-inspector { grid-template-columns: minmax(0, 1fr) 190px; }
.mirror-views { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); align-content: start; align-items: stretch; }
.mirror-eye { min-width: 0; }
.mirror-eye + .mirror-eye { border-inline-start: 1px solid var(--ui-border); }
.mirror-eye-header { justify-content: space-between; min-height: 22px; padding-inline: 6px; font-size: 11px; color: var(--ui-muted); }
.mirror-eye-header strong { font-weight: 400; }
.mirror-eye-header span { color: var(--ui-muted); font-family: var(--ui-mono); }
.mirror-frame { background: #000; display: grid; align-items: center; min-height: 130px; }
.mirror-frame svg { display: block; width: 100%; }
.mirror-eye-footer { border-top: 1px solid var(--ui-divider); padding: 6px; justify-content: space-between; flex-wrap: wrap; }
.mirror-eye-footer :deep(.ui-segmented button) { padding-inline: 6px; }
.mirror-eye-footer > span { color: var(--ui-muted); font-size: 11px; margin-inline: 3px; }
.mirror-inspector { padding: 9px 10px; border-left: 1px solid var(--ui-border); }
.mirror-inspector > strong { display: block; font-size: 12px; margin-bottom: 10px; }
.mirror-caption { display: block; color: var(--ui-muted); padding-bottom: 4px; font-size: 11px; }
.mirror-link { display: flex; align-items: center; justify-content: space-between; gap: 5px; margin-block-start: 9px; border-top: 1px solid var(--ui-divider); padding-top: 6px; font-size: 11px; }
.mirror-ranges { display: grid; gap: var(--ui-row-gap); margin-block-start: var(--ui-row-gap); font-size: 11px; }
.mirror-progress span { font-family: var(--ui-mono); font-variant-numeric: tabular-nums; }
.mirror-status { justify-content: space-between; min-height: 31px; padding: 5px 10px; border-top: 1px solid var(--ui-border); color: var(--ui-muted); font-size: 11px; }
.mirror-status [role="status"], .mirror-progress { display: inline-flex; align-items: center; gap: 6px; }
.mirror-status i { width: 6px; height: 6px; border-radius: 100%; background: currentColor; }
.mirror-status i.live { background: var(--ui-accent); }
.mirror-progress progress { width: min(18vw, 100px); height: 7px; accent-color: var(--ui-accent); }
@container (max-width: 590px) {
  .with-inspector { grid-template-columns: minmax(0, 1fr); }
  .mirror-inspector { border-left: 0; border-top: 1px solid var(--ui-border); display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: var(--ui-row-gap) 12px; }
  .mirror-inspector > strong { grid-column: 1 / -1; margin-bottom: 2px; }
  .mirror-link { align-self: end; margin: 0; padding: 0; border: 0; justify-self: end; }
  .mirror-ranges { grid-column: 1 / -1; margin-block-start: 0; }
}
@container (max-width: 340px) {
  .mirror-views { grid-template-columns: minmax(0, 1fr); }
  .mirror-eye + .mirror-eye { border-inline-start: 0; border-block-start: 1px solid var(--ui-border); }
  .mirror-inspector { display: block; }
  .mirror-ranges { margin-block-start: var(--ui-row-gap); }
}
</style>
