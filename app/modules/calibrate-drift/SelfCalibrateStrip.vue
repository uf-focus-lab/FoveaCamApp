<!--
  Runs the markerless drift measurement and shows where it is and what it found.
  spec: docs/spec/application/calibration.md#self-calibration-strip
-->
<script setup lang="ts">
import "@src/layouts/camera-row.css";
import { computed, ref, shallowRef, watch } from "vue";
import type { Session } from "@lib/orchestrator/client";
import { connectorError } from "@lib/connector/types";
import { controllerSession, useOutputOff } from "@src/components/controller-session";
import StateGlyph from "@src/components/StateGlyph.vue";
import UiIcon from "@src/ui/UiIcon.vue";
import UiButton from "@src/ui/UiButton.vue";
import UiNumberField from "@src/ui/UiNumberField.vue";
import "@src/ui/native-controls.css";
import SequenceMap from "@modules/calibrate-extrinsic/SequenceMap.vue";
import { mapPoints, plannedGrid, STOPPED } from "@modules/calibrate-extrinsic/sequence-view";
import type { CalibrateDriftContract } from "./contract";
import { boxOf, GRID_RANGE, GRID_SIDE } from "./self-calibrate-plan";
import { applyBlock, applyTitle, magnificationRows, measureBlock, parameterRows, stripStatus } from "./self-calibrate-view";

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

const outputOff = useOutputOff();
const blocked = computed(() => measureBlock(telemetry.value, { connected: controllerSession().telemetry.connected, outputOff: !!outputOff.value }));
const applyBlocked = computed(() => applyBlock(measured.value));
/** Until a measurement can be applied, or is. */
const measuresNext = computed(() => !blocked.value && !!applyBlocked.value && !measured.value.applied);
const status = computed(() => stripStatus(measured.value, refused.value));
const disagree = computed(() => measured.value.applyFault?.code === "matches_disagree");
const rows = computed(() => [
  ...parameterRows(measured.value, telemetry.value.saved, disagree.value).map(row => ({ ...row, key: row.name as string, old: null, unit: "mrad" })),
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
    <div class="line status" :class="status.state">
      <h3 class="way text-subheading" title="From what the pictures show of the scene, without markers"><UiIcon name="crosshair" :size="12" />Scene</h3>
      <StateGlyph :state="status.state" :title="status.title" />
      <span class="progress" title="Pose">{{ progress }}</span>
      <span class="count" title="Matches">{{ measured.samples || "—" }}</span>
      <span class="count" title="Matches that agree with one drift">{{ inliers }}</span>
      <span class="words" :title="status.title">{{ status.text }}</span>
    </div>
    <div class="strip">
      <SequenceMap class="map" :box="box" :points="points" :cols="grid.cols" :rows="grid.rows" />
      <div class="action-row">
        <!-- One button for both, so that the keyboard focus stays on it. -->
        <UiButton class="run" :variant="running ? 'running' : measuresNext ? 'primary' : 'default'" :icon="running ? 'stop' : 'play'" :disabled="!running && !!blocked" :pending="stopping"
          :title="running ? 'Stop and keep what was measured' : blocked ?? 'Measure the drift from the scene, without markers'"
          @click="running ? stop() : measure()">{{ running ? "Stop" : "Measure" }}</UiButton>
        <UiNumberField v-model="knownRange" class="range" label="Known range" title="Distance to a target at the centre of the wide view; pins the vergence"
          unit="m" :min="1" :max="1000" :step="0.5" :digits="2" :empty-value="0" placeholder="—" :disabled="running" />
        <UiButton class="run" icon="check" :variant="applyBlocked ? 'default' : 'primary'" :title="applyBlocked ?? applyTitle(rows)" :disabled="!!applyBlocked"
          :pending="applying" @click="apply">Apply</UiButton>
      </div>
      <div class="parameters">
        <div v-for="row in rows" :key="row.key" class="parameter" :title="row.title">
          <span class="label">{{ row.label }}</span>
          <span class="lane"><svg class="bar" viewBox="-1 -1 2 2" preserveAspectRatio="none" aria-hidden="true">
            <path class="axis" d="M-1 0H1M0 -1V1" />
            <path class="saved" :d="`M${row.saved} -1V1`" />
            <template v-if="row.bar">
              <rect class="sigma" :class="row.status" :x="row.bar.low" y="-.6" :width="row.bar.high - row.bar.low" height="1.2" />
              <path class="value" :class="row.status" :d="`M${row.bar.value} -.8V.8`" />
            </template>
          </svg><span v-if="row.old" class="dim">{{ row.old }} →</span></span>
          <span class="number"><span :class="{ kept: row.kept }">{{ row.value }}</span></span>
          <span class="number dim" :title="`One standard deviation, ${row.unit}`">{{ row.sigma }}</span>
          <span class="unit dim">{{ row.unit }}</span>
          <StateGlyph :state="row.status" :title="row.statusTitle" :size="12" />
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.self-calibrate { container-type: inline-size; margin-block-start: var(--sp-2); border-block-start: 1px solid var(--border); padding-block-start: var(--sp-2); font-size: var(--fs-body); }
.strip { display: grid; grid-template: auto 1fr / var(--w-choice) minmax(0, 1fr); gap: var(--sp-2) var(--sp-8); align-items: start; }
.map { inline-size: 100%; grid-row: 1 / -1; }
.parameters { display: grid; min-inline-size: 0; }
.line { display: flex; align-items: center; gap: var(--sp-4); min-inline-size: 0; }
.way { display: flex; align-items: center; gap: var(--sp-4); inline-size: var(--w-label); font-family: var(--font-mono); }
.run { padding-inline: var(--sp-6); }
.range { min-inline-size: 0; }
.status { block-size: var(--h-row); }
.status, .parameter { font: var(--fs-label)/var(--h-table-row) var(--font-mono); white-space: pre; font-variant-numeric: tabular-nums; }
.progress { inline-size: 7ch; }
.count { inline-size: 5ch; text-align: end; color: var(--text-muted); }
.words { min-inline-size: 0; margin-inline-start: auto; overflow: hidden; text-overflow: ellipsis; color: var(--ui-muted); }
.status.ok .words { color: var(--ok); }
.status.warning .words { color: var(--warn); }
.status.fault .words { color: var(--danger-text); }
/* Why it ended needs the room, and nothing was counted. */
.status.fault .count { display: none; }
.parameter { display: grid; grid-template-columns: 8ch minmax(0, 1fr) 6ch 5ch 4ch 12px; align-items: center; gap: var(--sp-6); }
.label { color: var(--text-muted); overflow: hidden; text-overflow: ellipsis; }
.number { text-align: end; font-variant-ligatures: none; }
.dim { color: var(--text-muted); }
.lane { display: flex; align-items: center; gap: var(--sp-4); min-inline-size: 0; overflow: hidden; }
.kept { color: var(--text-muted); text-decoration: line-through; }
.bar { display: block; flex: 1; min-inline-size: 0; block-size: 10px; }
.bar > * { fill: none; vector-effect: non-scaling-stroke; }
.axis { stroke: var(--tint-4); }
.saved { stroke: var(--text-strong); stroke-dasharray: 2 2; }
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
@container (max-width: 380px) { .strip { grid-template-columns: var(--w-label) minmax(0, 1fr); } }
@container (max-width: 352px) {
  /* The words stand whole, in place of the counts. */
  .status.warning .count { display: none; }
  .strip { grid-template-columns: var(--w-number) minmax(0, 1fr); gap: var(--sp-2) var(--sp-6); }
  .map { grid-row: 2; }
  .action-row { grid-column: 1 / -1; }
  .run { gap: var(--sp-4); }
  .parameter { grid-template-columns: 8ch minmax(0, 1fr) 6ch 5ch 12px; gap: var(--sp-2); }
  .unit { display: none; }
}
</style>
