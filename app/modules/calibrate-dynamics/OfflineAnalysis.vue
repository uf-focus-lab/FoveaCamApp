<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed, onUnmounted, ref, shallowRef, watch, watchEffect } from "vue";
import "@src/ui/native-controls.css";
import UiButton from "@src/ui/UiButton.vue";
import UiNumberField from "@src/ui/UiNumberField.vue";
import UiSegmented from "@src/ui/UiSegmented.vue";
import UiSelect from "@src/ui/UiSelect.vue";
import UiToggle from "@src/ui/UiToggle.vue";
import { detectSpots, dominantAxis, exposureKnots, measure, voltage, type Measurement } from "./analysis";
import { demoDelay, demoSettings, demoSource } from "./demo";
import type { PulseBatch } from "./clock";
import { identifyResponse, type OpticalDraft } from "./identification";
import { openDynamics } from "./source";
import PulsePlot from "./PulsePlot.vue";
import type { DynamicsFrame, DynamicsRaster, DynamicsSource } from "./types";

const demo = demoSource();
const source = shallowRef<DynamicsSource>(demo);
const synthetic = computed(() => source.value === demo);
const index = ref(0);
const frame = computed(() => source.value.frames[index.value]);
const eye = computed(() => frame.value.eye);
const frames = computed(() => source.value.frames.flatMap((entry, i) => entry.eye === eye.value ? [i] : []));
const ordinal = computed(() => frames.value.indexOf(index.value));
const counterpart = computed(() => source.value.frames.findIndex(f =>
  f.eye !== eye.value && f.exposureId === frame.value.exposureId));
const eyes = computed(() => (["L", "R"] as const).map(value =>
  ({ value, label: value, disabled: value !== eye.value && counterpart.value < 0 })));
const exposures = computed(() => source.value.frames.map((f, value) =>
  ({ value, label: `${f.eye} · Exposure ${f.exposureId} · ${f.targetId} · #${f.frameSeq}` })));
const axes = [{ label: "X", value: "x" }, { label: "Y", value: "y" }] as const;
const raster = shallowRef<DynamicsRaster>();
const opening = ref(false);
const error = ref("");
const draft = shallowRef<OpticalDraft>();
const batch = shallowRef<PulseBatch>();
const recovering = ref(false);
const responseFile = ref<HTMLInputElement>();
const responseRows = computed(() => draft.value ? Object.values(draft.value.eyes).flatMap(eye =>
  (["x", "y"] as const).map(axis => ({ channel: eye.side + " " + axis.toUpperCase(), ...eye[axis] }))) : []);
const canvas = ref<HTMLCanvasElement>();
const threshold = ref(12);
const settings = ref<Measurement>(demoSettings("L"));
const probe = ref(0);
const residual = ref(false);
const spots = computed(() => raster.value ? detectSpots(raster.value, threshold.value) : []);
const analysis = computed(() => measure(spots.value, frame.value, settings.value));
const samples = computed(() => analysis.value.samples);
const fit = computed(() => analysis.value.fit);
const rejected = computed(() => spots.value.filter(p => p.rejection));
const selected = computed(() => samples.value[probe.value]);
const valid = computed(() => samples.value[0]?.us != null);
const times = computed(() => valid.value ? samples.value.map(s => s.us!) : []);
const indexed = computed({
  get: () => !!settings.value.reference,
  set: (on: boolean) => {
    settings.value.reference = on ? synthetic.value ? demoSettings(eye.value).reference
      : { firstUs: 0, zeroPx: 0, pxPerVolt: 0 } : null;
  },
});

function switchEye(to: DynamicsFrame["eye"] | null) {
  if (to && to !== eye.value && counterpart.value >= 0) index.value = counterpart.value;
}

function show(next: DynamicsSource) {
  if (!next.frames.length) {
    next.close?.();
    throw new Error("No associated fovea frames");
  }
  draft.value = undefined;
  source.value.close?.();
  source.value = next;
  index.value = 0;
  threshold.value = 12;
  error.value = "";
  settings.value = next === demo ? demoSettings("L") : {
    axis: "x", voltageAxis: "x", reverse: false, hz: 1000, dutyPct: 1, reference: null,
  };
}

let closed = false;
async function open() {
  opening.value = true;
  try {
    const next = await openDynamics();
    if (closed) next?.close?.();
    else if (next) show(next);
  } catch (e) {
    error.value = String(e);
  } finally {
    opening.value = false;
  }
}
onUnmounted(() => {
  closed = true;
  source.value.close?.();
});

watch([source, index], async ([current, i], previous, onCleanup) => {
  let stale = false;
  onCleanup(() => { stale = true; });
  raster.value = undefined;
  error.value = "";
  const f = current.frames[i];
  const changedEye = previous[0] !== current || previous[0]?.frames[previous[1] ?? 0]?.eye !== f.eye;
  if (!synthetic.value) settings.value.reference = null;
  try {
    const image = await current.load(i);
    if (stale) return;
    raster.value = image;
    if (changedEye) {
      if (synthetic.value) settings.value = demoSettings(f.eye);
      else {
        settings.value.axis = dominantAxis(spots.value);
        settings.value.voltageAxis = dominantAxis(exposureKnots(f));
        settings.value.reverse = false;
      }
    }
  } catch (e) {
    if (!stale) error.value = String(e);
  }
}, { immediate: true });
watch([spots, () => settings.value.reverse, () => settings.value.axis], () => { probe.value = 0; });
watch([source, threshold, () => settings.value.hz, () => settings.value.dutyPct], () => { batch.value = undefined; });

async function recoverClock() {
  const current = source.value;
  if (!current.recover) return;
  const { hz, dutyPct } = settings.value;
  const thresholdPct = threshold.value;
  recovering.value = true;
  error.value = "";
  try {
    const result = await current.recover({ hz, dutyPct, thresholdPct });
    if (current === source.value && settings.value.hz === hz && settings.value.dutyPct === dutyPct &&
        threshold.value === thresholdPct) batch.value = result;
  } catch (e) {
    if (current === source.value) error.value = String(e);
  } finally {
    recovering.value = false;
  }
}

watchEffect(() => {
  if (!canvas.value || !raster.value) return;
  const { pixels, width, height, max } = raster.value;
  canvas.value.width = width;
  canvas.value.height = height;
  const ctx = canvas.value.getContext("2d")!;
  const image = ctx.createImageData(width, height);
  for (let i = 0; i < pixels.length; i++) {
    const level = pixels[i] * 255 / max;
    image.data[i * 4] = image.data[i * 4 + 1] = image.data[i * 4 + 2] = level;
    image.data[i * 4 + 3] = 255;
  }
  ctx.putImageData(image, 0, 0);
}, { flush: "post" });

const command = computed(() => {
  const f = frame.value, axis = settings.value.voltageAxis;
  const line = exposureKnots(f).map(k => ({ t: k.us, value: k[axis] }));
  if (indexed.value) for (const t of times.value) {
    const value = voltage(f.command, t, axis);
    if (value != null) line.push({ t, value });
  }
  return line.sort((a, b) => a.t - b.t);
});
const position = computed(() => times.value.map((t, i) => ({ t, value: samples.value[i].positionPx })));
const model = computed(() => fit.value?.modelPx.map((value, i) => ({ t: times.value[i], value })));
const showResidual = computed(() => residual.value && !!fit.value);
const derivative = computed(() => showResidual.value
  ? fit.value!.residualPx.map((value, i) => ({ t: times.value[i], value }))
  : samples.value.flatMap(s => s.speedMidpointUs === null ? [] : [{ t: s.speedMidpointUs, value: s.speedPxMs! }]));
const endUs = computed(() => indexed.value || !valid.value ? frame.value.durationUs : times.value.at(-1)!);
const summary = computed(() => {
  const speeds = samples.value.flatMap(p => p.speedPxMs == null ? [] : [p.speedPxMs]);
  return speeds.length ? (speeds.reduce((a, b) => a + b, 0) / speeds.length).toFixed(2) : "—";
});

async function importResponse() {
  const file = responseFile.value?.files?.[0];
  if (!file) return;
  responseFile.value!.value = "";
  opening.value = true;
  error.value = "";
  draft.value = undefined;
  try {
    draft.value = await identifyResponse(await file.text());
  } catch (e) {
    error.value = String(e);
  } finally {
    opening.value = false;
  }
}

function save() {
  const img = raster.value!;
  const data = {
    schema: "fovea.mirror-dynamics/v1", synthetic: synthetic.value, source: source.value.name,
    frame: frame.value, sensor: { width: img.width, height: img.height, max: img.max },
    thresholdPct: threshold.value, settings: settings.value,
    timeOrigin: indexed.value ? "exposure-open" : "first-pulse", commandOrigin: "exposure-open",
    rejected: rejected.value, ...analysis.value,
  };
  download(data, ["mirror-dynamics", synthetic.value ? "demo" : "fcap", eye.value, frame.value.exposureId, frame.value.frameSeq].join("-"));
}

function download(data: unknown, name: string) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
  a.download = name + ".json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
</script>

<template>
  <section class="dynamics native-controls ui-controls">
    <header class="row toolbar">
      <UiButton icon="folder" :pending="opening" @click="open">Open FCAP</UiButton>
      <input ref="responseFile" type="file" hidden accept=".json" @change="importResponse" />
      <UiButton icon="folder" :disabled="opening" title="Fit a measured optical-response.v1 JSON file" @click="responseFile?.click()">Fit response</UiButton>
      <UiButton icon="chart" :pressed="synthetic" :disabled="opening" @click="show(demo)">Demo</UiButton>
      <strong class="source" :class="{ synthetic }" :title="source.name">{{ source.name }}</strong>
      <UiSegmented :model-value="eye" :options="eyes" label="Fovea" @update:model-value="switchEye"
        :title="counterpart < 0 ? 'One eye recorded this exposure. Select another from the list.' : 'Same exposure on the other eye'" />
      <div class="row visits">
        <UiButton icon="chevron-left" title="Previous exposure" aria-label="Previous exposure" :disabled="ordinal === 0"
          @click="index = frames[ordinal - 1]" />
        <UiSelect v-model="index" class="exposure" label="Recorded exposure" :options="exposures" />
        <UiButton icon="chevron-right" title="Next exposure" aria-label="Next exposure" :disabled="ordinal === frames.length - 1"
          @click="index = frames[ordinal + 1]" />
      </div>
      <UiButton icon="file-export" aria-label="Export measurement" title="Export JSON" :disabled="!raster" @click="save" />
    </header>
    <p v-if="error" role="alert">{{ error }}</p>
    <section v-if="draft" class="response">
      <div class="row">
        <strong>{{ draft.source }} · {{ draft.lpfHz }} Hz · {{ draft.measured }}</strong>
        <UiButton class="push" icon="file-export" @click="download(draft, 'mirror-dynamics-draft-' + draft.controllerSerial)">Export draft</UiButton>
        <UiButton icon="close" title="Dismiss response" aria-label="Dismiss response" @click="draft = undefined" />
      </div>
      <table>
        <thead><tr><th>Axis</th><th>Samples</th><th>Optical lag (µs)</th><th>Speed (px/ms)</th><th>RMS (px)</th>
          <th>Midpoint gap at 0 → {{ draft.correctionUs }} µs (px)</th></tr></thead>
        <tbody><tr v-for="r of responseRows" :key="r.channel">
          <th>{{ r.channel }}</th><td>{{ r.n }}</td><td>{{ r.opticalDelayUs.toFixed(0) }} ± {{ r.timingUncertaintyUs }}</td>
          <td>{{ r.speedPxPerMs.toFixed(2) }}</td><td>{{ r.residualPx.toFixed(2) }}</td>
          <td>{{ r.beforePx.toFixed(2) }} → {{ r.afterPx.toFixed(2) }}</td>
        </tr></tbody>
      </table>
    </section>
    <div class="workspace">
      <div class="capture">
        <div class="row caption">
          <strong>{{ eye === 'L' ? 'Left' : 'Right' }} Fovea</strong>
          <span class="push">{{ (frame.durationUs / 1000).toFixed(3) }} ms</span>
          <span v-if="raster">{{ raster.width }} × {{ raster.height }}</span>
        </div>
        <div class="image">
          <div v-if="raster" class="plane" :style="{ '--ratio': raster.width / raster.height }">
            <canvas ref="canvas" />
            <svg :viewBox="[-0.5, -0.5, raster.width, raster.height].join(' ')" role="img" aria-label="Detected LED centroids">
              <circle v-for="(p, i) in rejected" :key="'r'+i" :cx="p.x" :cy="p.y" :r="raster.width / 96" class="invalid">
                <title>{{ p.rejection }}</title>
              </circle>
              <g v-for="(p, i) in samples" :key="i" @pointerenter="probe = i" @click="probe = i">
                <circle :cx="p.x" :cy="p.y" :r="raster.width / 70" :class="{ active: probe === i }" />
                <circle :cx="p.x" :cy="p.y" :r="raster.width / 50" class="hit" />
              </g>
            </svg>
          </div>
          <span v-else>{{ error ? 'Frame unavailable' : 'Loading…' }}</span>
        </div>
        <div class="row readout">
          <template v-if="selected">
            <UiButton icon="chevron-left" title="Previous spot" aria-label="Previous spot" :disabled="!probe" @click="probe--" />
            <input type="range" aria-label="Spot" v-model.number="probe" min="0" :max="samples.length - 1" step="1" />
            <UiButton icon="chevron-right" title="Next spot" aria-label="Next spot" :disabled="probe >= samples.length - 1" @click="probe++" />
            <output>{{ probe + 1 }} / {{ samples.length }}</output>
            <output>{{ selected.x.toFixed(1) }}, {{ selected.y.toFixed(1) }} px</output>
            <output>{{ (selected.peak * 100 / raster!.max).toFixed(0) }}%</output>
          </template>
          <span v-else>No valid spots</span>
        </div>
        <div class="controls">
          <label>Threshold<UiNumberField v-model="threshold" label="Detection threshold" :min="0.1" :max="99" :digits="1" :step="1" unit="%" /></label>
          <label>Image axis<UiSegmented :model-value="settings.axis" wide label="Image axis" :options="axes"
            @update:model-value="$event && (settings.axis = $event)" /></label>
          <label class="reverse">Reverse<UiToggle v-model="settings.reverse" label="Decreasing image coordinate" title="Order by decreasing image coordinate" /></label>
          <label>PWM<UiNumberField v-model="settings.hz" label="Pulse frequency" :min="1" :max="100000" :digits="1" :step="10" unit="Hz" /></label>
          <label>Duty<UiNumberField v-model="settings.dutyPct" label="Pulse duty" :min="0.01" :max="100" :digits="2" :step="0.1" unit="%" /></label>
          <label>Drive axis<UiSegmented :model-value="settings.voltageAxis" wide label="Drive axis" :options="axes"
            @update:model-value="$event && (settings.voltageAxis = $event)" /></label>
          <div class="row reference">
            <strong>Indexed PWM</strong>
            <UiToggle v-model="indexed" label="Use known timing and static calibration" title="Requires timing referenced to exposure opening and a calibrated image axis" />
            <span v-if="synthetic" class="push">Simulated lag {{ demoDelay[eye] }} µs</span>
            <template v-else-if="batch">
              <output class="push" :title="batch.clock.mismatches + ' mismatches / ' + batch.clock.observations + ' frames'">{{ batch.clock.hz.toFixed(4) }} Hz · {{ batch.samples.length }} pulses</output>
              <UiButton icon="file-export" title="Export timed pulse observations" aria-label="Export timed pulse observations" @click="download(batch, 'mirror-pulses')" />
            </template>
            <UiButton v-else class="push" icon="chart" :pending="recovering" @click="recoverClock"
              title="Fit a free-running LED clock across a short-exposure recording">Fit PWM clock</UiButton>
          </div>
          <template v-if="settings.reference">
            <label title="First optical pulse center after exposure opens">First center
              <UiNumberField v-model="settings.reference.firstUs" label="First pulse center" :min="0" :max="1000000" :digits="1" :step="5" unit="µs" />
            </label>
            <label title="Image coordinate of the stationary light at zero differential drive">At 0 V
              <UiNumberField v-model="settings.reference.zeroPx" label="Pixel at zero drive" :min="-100000" :max="100000" :digits="2" :step="1" unit="px" />
            </label>
            <label title="Signed static slope along the image axis">Scale
              <UiNumberField v-model="settings.reference.pxPerVolt" label="Signed pixel scale" :min="-100000" :max="100000" :digits="2" :step="0.1" unit="px/V" />
            </label>
          </template>
        </div>
      </div>
      <div class="analysis">
        <div class="summary">
          <div>Mean speed<strong>{{ summary }} <small>px/ms</small></strong></div>
          <div>Effective lag<strong>{{ fit?.delayUs ?? '—' }} <small>µs</small></strong></div>
          <div>RMS error<strong>{{ fit?.rmsPx.toFixed(2) ?? '—' }} <small>px</small></strong></div>
        </div>
        <PulsePlot v-model="probe" :title="'Command ' + settings.voltageAxis.toUpperCase()" unit="V" color="var(--warn)"
          :points="command" :probes="indexed ? times : []" :end="frame.durationUs" empty="No command samples" />
        <PulsePlot v-model="probe" :title="'Image ' + settings.axis.toUpperCase()" unit="px" color="var(--role-l)"
          :points="position" :reference="model" :probes="times" :end="endUs" :empty="analysis.reason" :relative="!indexed" measured />
        <PulsePlot v-model="probe" :title="showResidual ? 'Residual' : 'Speed'" :unit="showResidual ? 'px' : 'px/ms'" color="var(--role-r)"
          :points="derivative" :probes="derivative.map(p => p.t)" :probe-offset="showResidual ? 0 : 1"
          :end="endUs" :empty="analysis.reason" :relative="!indexed" measured />
        <div class="row footer">
          <span v-if="valid && !fit">{{ analysis.reason }}</span>
          <template v-else-if="fit">
            <label class="row">Residual <UiToggle v-model="residual" label="Show residual instead of speed" /></label>
          </template>
          <output v-if="selected?.us != null" class="push">{{ indexed ? 't' : 'Δt' }} {{ (selected.us / 1000).toFixed(3) }} ms</output>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.dynamics { display: grid; align-content: start; gap: var(--sp-8); box-sizing: border-box; width: 100%; min-height: 100%; padding: var(--sp-8);
  color: var(--text-strong); font: var(--fs-body) var(--font-mono); font-variant-numeric: tabular-nums; }
.row { display: flex; align-items: center; gap: var(--sp-8); }
.push { margin-left: auto; }
.response { border-bottom: 1px solid var(--border-strong); padding-bottom: var(--sp-8); }
.response table { width: 100%; margin-top: var(--sp-6); text-align: right; }
.response th { color: var(--text-muted); font-weight: normal; }
.response th:first-child { text-align: left; }
.toolbar { flex-wrap: wrap; border-bottom: 1px solid var(--border-strong); padding-bottom: var(--sp-8); }
.source { flex: 1; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; min-width: var(--w-label); }
.synthetic { color: var(--warn); }
.visits { gap: var(--sp-4); }
.exposure { max-width: var(--w-slider); }
.workspace { display: grid; grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr); gap: var(--sp-8); }
.capture { display: flex; flex-direction: column; min-width: 0; }
.caption { height: var(--h-caption); }
.caption span, .footer, .readout, .image { color: var(--text-muted); }
.image { display: grid; place-items: center; flex: 1 0 215px; background: var(--bg-canvas); container-type: size; }
.plane { position: relative; width: min(100cqw, calc(100cqh * var(--ratio))); aspect-ratio: var(--ratio); }
canvas, .plane svg { display: block; width: 100%; height: 100%; position: absolute; inset: 0; }
circle { fill: none; stroke: var(--role-l); stroke-opacity: .52; vector-effect: non-scaling-stroke; }
circle.invalid { stroke: var(--danger-text); }
circle.active { stroke: var(--warn); stroke-width: 2; stroke-opacity: 1; }
.hit { pointer-events: all; cursor: crosshair; stroke: transparent; }
.readout { height: calc(var(--h-control) + var(--sp-8)); gap: var(--sp-6); }
.readout input { min-width: var(--w-short); flex: 1; accent-color: var(--accent-bright); }
.readout output { text-align: right; min-width: 7ch; }
.readout output:nth-last-child(2) { min-width: 18ch; }
.controls { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--sp-4) var(--sp-8); min-height: calc(5 * var(--h-control) + 3 * var(--h-table-row) + var(--sp-8)); align-content: start; }
.controls label { display: grid; gap: var(--sp-2); justify-items: start; color: var(--text-muted); }
.controls label > * { width: 100%; color: var(--text-strong); }
.controls .reverse > * { width: auto; }
.reference { grid-column: 1 / -1; border-top: 1px solid var(--border-strong); padding-top: var(--sp-8); }
/* The page less the bar of modes, the toolbar and the gaps around them. */
.analysis { min-width: 0; min-height: calc(var(--page-height) - 2 * var(--h-control) - 2 * var(--sp-6) - 4 * var(--sp-8) - 2px); display: grid; grid-template-rows: auto repeat(3, 1fr) var(--h-control);
  gap: var(--sp-8); padding-left: var(--sp-8); border-left: 1px solid var(--border-strong); }
.summary { display: grid; grid-template-columns: repeat(3, 1fr); gap: var(--sp-8); color: var(--text-muted); }
.summary strong { display: block; padding-top: var(--sp-4); color: var(--text); font-size: var(--fs-title); }
.summary small { font-size: var(--fs-label); font-weight: 400; color: var(--text-muted); }
[role="alert"] { color: var(--danger-text); margin: 0; }
@media (max-width: 900px) {
  .workspace { grid-template-columns: minmax(0, 1fr); }
  .analysis { min-height: calc(24 * var(--h-control)); border: 0; padding: 0; }
  .image { flex-basis: 43vw; }
}
</style>
