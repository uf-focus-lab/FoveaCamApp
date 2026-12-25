<!--
  Runs the markerless drift measurement and shows where it is and what it found.
  spec: docs/spec/application/calibration.md#self-calibration-strip
-->
<script setup lang="ts">
import { computed, ref, shallowRef, watch } from "vue";
import type { Session } from "@lib/orchestrator/client";
import { connectorError } from "@lib/connector/types";
import StateGlyph from "@src/components/StateGlyph.vue";
import UiButton from "@src/ui/UiButton.vue";
import UiNumberField from "@src/ui/UiNumberField.vue";
import "@src/ui/native-controls.css";
import SequenceMap from "@modules/calibrate-extrinsic/SequenceMap.vue";
import { mapPoints, plannedGrid, STOPPED } from "@modules/calibrate-extrinsic/sequence-view";
import type { CalibrateDriftContract } from "./contract";
import { boxOf, GRID_RANGE, GRID_SIDE } from "./self-calibrate-plan";
import { applyBlock, magnificationRows, measureBlock, parameterRows, stripStatus } from "./self-calibrate-view";

const props = defineProps<{ session: Session<CalibrateDriftContract> }>();
const telemetry = computed(() => props.session.telemetry);
const measured = computed(() => telemetry.value.selfCalibration);
const running = computed(() => measured.value.phase !== "idle");

/** Metres; 0 = not known. */
const knownRange = ref(0);
const refused = shallowRef<{ code: string; message: string } | null>(null);
const stopping = ref(false), applying = ref(false);
watch(running, () => { stopping.value = false; });

async function attempt(run: () => Promise<unknown>) {
  refused.value = null;
  try {
    await run();
  } catch (error) {
    const { code, message } = connectorError(error);
    refused.value = { code, message };
  }
}
const measure = () => attempt(() =>
  props.session.call("selfCalibrate", knownRange.value ? { knownRange: knownRange.value } : {}, { expected: STOPPED }));
async function stop() {
  stopping.value = true;
  await props.session.call("stopSequence", undefined).catch(() => { stopping.value = false; });
}
async function apply() {
  applying.value = true;
  await attempt(() => props.session.call("applyDrift", undefined));
  applying.value = false;
}

const blocked = computed(() => measureBlock(telemetry.value));
const applyBlocked = computed(() => applyBlock(measured.value));
const status = computed(() => stripStatus(measured.value, refused.value, telemetry.value.mirrorHalted));
const disagree = computed(() => measured.value.applyFault?.code === "matches_disagree");
const rows = computed(() => [
  ...parameterRows(measured.value.estimate, telemetry.value.saved, disagree.value).map(row => ({ ...row, key: row.name as string, old: null, unit: "mrad" })),
  ...magnificationRows(measured.value.magnification, disagree.value).map(row => ({ ...row, key: `zoom${row.eye}`, unit: "%" })),
]);
const box = computed(() => measured.value.box ?? boxOf(GRID_RANGE));
const grid = computed(() => measured.value.grid ?? plannedGrid(box.value, GRID_SIDE, GRID_SIDE));
const points = computed(() => mapPoints(grid.value, { phase: running.value ? "zigzag" : "idle", index: measured.value.index }));
const progress = computed(() => `${measured.value.index || "—"}`.padStart(3) + "/" + `${measured.value.total || "—"}`.padEnd(3));
const inliers = computed(() => measured.value.inlierRatio === null ? "—" : `${Math.round(measured.value.inlierRatio * 100)}%`);
</script>

<template>
  <section class="self-calibrate ui-controls native-controls" aria-label="Self-calibration">
    <div class="strip">
      <SequenceMap class="map" :box="box" :points="points" :cols="grid.cols" :rows="grid.rows" />
      <div class="line controls">
        <!-- One button for both, so that the keyboard focus stays on it. -->
        <UiButton class="run" :class="{ active: running }" :icon="running ? 'stop' : 'play'" :disabled="!running && !!blocked" :pending="stopping"
          :title="running ? 'Stop and keep what was measured' : blocked ?? 'Measure the drift from the scene, without markers'"
          @click="running ? stop() : measure()">{{ running ? "Stop" : "Measure" }}</UiButton>
        <UiNumberField v-model="knownRange" class="range" label="Known range" title="Distance to a target at the centre of the wide view; pins the vergence"
          unit="m" :min="1" :max="1000" :step="0.5" :digits="2" :empty-value="0" placeholder="—" :disabled="running" />
        <UiButton class="run" icon="check" variant="primary" :title="applyBlocked ?? 'Save the measured drift and zoom of both eyes; struck values stay as they are'" :disabled="!!applyBlocked"
          :pending="applying" @click="apply">Apply</UiButton>
      </div>
      <div class="line status">
        <StateGlyph :state="status.state" :title="status.title" />
        <span class="progress" title="Pose">{{ progress }}</span>
        <span class="count" title="Matches">{{ measured.samples || "—" }}</span>
        <span class="count" title="Matches that agree with one drift">{{ inliers }}</span>
        <span class="code" :class="{ failed: status.state === 'fault' }" :title="status.title">{{ status.code }}</span>
      </div>
      <div class="parameters">
        <div v-for="row in rows" :key="row.key" class="parameter" :class="{ zoom: row.old !== null }" :title="row.title">
          <span class="label">{{ row.label }}</span>
          <svg class="bar" viewBox="-1 -1 2 2" preserveAspectRatio="none" aria-hidden="true">
            <path class="axis" d="M-1 0H1M0 -1V1" />
            <path class="saved" :d="`M${row.saved} -1V1`" />
            <template v-if="row.bar">
              <rect class="sigma" :class="row.status" :x="row.bar.low" y="-.6" :width="row.bar.high - row.bar.low" height="1.2" />
              <path class="value" :class="row.status" :d="`M${row.bar.value} -.8V.8`" />
            </template>
          </svg>
          <span class="number"><span v-if="row.old" class="dim">{{ row.old }}→</span><span :class="{ kept: row.kept }">{{ row.value }}</span></span>
          <span class="number dim" :title="`One standard deviation, ${row.unit}`">{{ row.sigma }}<span class="unit">&nbsp;{{ row.unit }}</span></span>
          <StateGlyph :state="row.status" :title="row.statusTitle" :size="12" />
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.self-calibrate { container-type: inline-size; margin-block-start: 4px; border-block-start: 1px solid var(--border-strong); padding-block-start: 8px; font-size: 12px; }
.strip { display: grid; grid-template: auto auto 1fr / 116px minmax(0, 1fr); gap: 2px 8px; align-items: start; }
.map { inline-size: 100%; grid-row: 1 / -1; }
.parameters { display: grid; row-gap: 2px; min-inline-size: 0; }
.line { display: flex; align-items: center; gap: 4px; min-inline-size: 0; }
.run { inline-size: 82px; padding-inline: 6px; justify-content: start; }
.run.active { border-color: var(--text); }
.range { flex: 0 1 72px; min-inline-size: 0; }
.status, .parameter { font: 11px/16px var(--ui-mono); white-space: pre; font-variant-numeric: tabular-nums; }
.progress { inline-size: 7ch; }
.count { inline-size: 5ch; text-align: end; color: var(--text-dim); }
.code { min-inline-size: 0; margin-inline-start: 1ch; overflow: hidden; text-overflow: ellipsis; color: var(--ui-muted); }
.code.failed { color: var(--danger-text); }
.parameter { display: grid; grid-template-columns: 8ch minmax(24px, 1fr) 6ch 11ch 12px; align-items: center; gap: 1ch; line-height: 14px; }
.label { color: var(--text-muted); overflow: hidden; text-overflow: ellipsis; }
.number { text-align: end; font-variant-ligatures: none; }
.dim { color: var(--text-dim); }
.kept { color: var(--text-dim); text-decoration: line-through; }
.parameter.zoom { grid-template-columns: 8ch minmax(24px, 1fr) 11ch 8ch 12px; }
.bar { display: block; inline-size: 100%; block-size: 10px; }
.bar > * { fill: none; vector-effect: non-scaling-stroke; }
.axis { stroke: var(--tint-4); }
.saved { stroke: var(--text-dim); stroke-dasharray: 2 2; }
.sigma { opacity: .35; }
.sigma.ok { fill: var(--ok); }
.sigma.warning { fill: var(--warn); }
.sigma.fault { fill: var(--danger-text); }
.sigma.idle { fill: var(--text-faint); }
.value { stroke-width: 2px; }
.value.ok { stroke: var(--ok); }
.value.warning { stroke: var(--warn); }
.value.fault { stroke: var(--danger-text); }
.value.idle { stroke: var(--text-faint); }
@container (max-width: 370px) {
  .strip { grid-template-columns: 64px minmax(0, 1fr); gap: 2px 6px; }
  .map { grid-row: 3; }
  .controls, .status { grid-column: 1 / -1; }
  .run { padding-inline: 5px; gap: 4px; }
  .range { flex: 1 1 58px; }
  .status { font-size: var(--fs-xs); }
  .parameter { grid-template-columns: 8ch minmax(20px, 1fr) 6ch 6ch 12px; gap: .8ch; }
  .parameter.zoom { grid-template-columns: 8ch minmax(12px, 1fr) 11ch 6ch 12px; }
  .unit { display: none; }
}
</style>
