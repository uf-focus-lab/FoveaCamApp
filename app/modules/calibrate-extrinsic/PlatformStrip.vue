<!--
  Runs the platform sequences and shows where they are.
  spec: docs/spec/application/calibrate-extrinsic.md#sequence-strip
-->
<script setup lang="ts">
import { computed, ref, shallowRef, watch } from "vue";
import type { Session } from "@lib/orchestrator/client";
import { connectorError } from "@lib/connector/types";
import StateGlyph from "@src/components/StateGlyph.vue";
import { useOperations } from "@src/connector/use-connector";
import UiButton from "@src/ui/UiButton.vue";
import UiIcon from "@src/ui/UiIcon.vue";
import UiNumberField from "@src/ui/UiNumberField.vue";
import type { Status } from "@src/ui/status";
import "@src/ui/native-controls.css";
import type { CalibrateExtrinsicContract, SequenceFault } from "./contract";
import {
  endFault, follow, loggedGrid, mapPoints, NO_TRACK, outcome, rangeText,
  type Blocks, type LoggedGrid, type Platform,
} from "./sequence-view";
import SequenceMap from "./SequenceMap.vue";

const props = defineProps<{ session: Session<CalibrateExtrinsicContract>; platform: Platform; blocks: Blocks }>();
const operations = useOperations();
const sequence = computed(() => props.session.telemetry.sequence);

const cols = ref(5), rows = ref(5), step = ref(1);
const refused = shallowRef<SequenceFault | null>(null);
/** The newest grid started here; the connector's log does not hold it. */
const own = shallowRef<LoggedGrid | null>(null);
const stopping = ref(false);
watch(() => sequence.value.phase, () => { stopping.value = false; });

async function start(run: () => Promise<unknown>) {
  refused.value = null;
  try {
    await run();
  } catch (error) {
    const { code, message } = connectorError(error);
    refused.value = { code, message };
  }
}
const findLimits = () => start(() => props.session.call("findLimits", { step: step.value }));
const runGrid = () => start(async () => {
  const run = { t: Date.now(), grid: { cols: cols.value, rows: rows.value }, skipped: null };
  own.value = run;
  const { skipped } = await props.session.call("runZigzag", { ...run.grid, step: step.value });
  if (own.value === run) own.value = { ...run, skipped };
});
async function stop() {
  stopping.value = true;
  await props.session.call("stopSequence", undefined).catch(() => { stopping.value = false; });
}

const track = shallowRef(NO_TRACK);
watch([sequence, () => props.session.telemetry.records.length], ([now, samples]) => {
  track.value = follow(track.value, now, samples);
}, { immediate: true });

const grid = computed(() => {
  const { total } = sequence.value;
  if (total === null) return { grid: { cols: cols.value, rows: rows.value }, skipped: null };
  const logged = loggedGrid(operations.value);
  const newest = [own.value, logged].filter(run => run !== null).sort((a, b) => b.t - a.t)[0];
  // Another count belongs to a grid this window knows nothing about.
  return newest && newest.grid.cols * newest.grid.rows === total ? newest : null;
});
/** A running grid shows its own size, whoever started it. */
const shown = computed(() => sequence.value.phase === "zigzag" && grid.value ? grid.value.grid : { cols: cols.value, rows: rows.value });
const marks = computed(() => {
  const { phase, total } = sequence.value;
  return phase === "idle" && total !== null && grid.value?.skipped ? outcome(total, grid.value.skipped) : track.value.marks;
});
const points = computed(() => sequence.value.box && grid.value
  ? mapPoints(sequence.value.box, grid.value.grid, sequence.value, marks.value) : []);

const skipped = computed(() => Object.values(marks.value).filter(({ state }) => state === "skipped").length);
const fault = computed(() => sequence.value.phase === "idle" ? refused.value ?? endFault(sequence.value) : null);
const status = computed<{ state: Status; title: string }>(() => {
  const { phase, box, total } = sequence.value;
  if (phase !== "idle") return { state: "pending", title: phase === "limits" ? "Finding the limits" : "Sampling the grid" };
  if (fault.value) return { state: "fault", title: fault.value.message };
  if (skipped.value) return { state: "warning", title: `${skipped.value} points skipped` };
  if (box) return { state: "ok", title: total === null ? "Limits found" : "Grid sampled" };
  return { state: "idle", title: "No limits yet" };
});
const progress = computed(() => {
  const { index, total } = sequence.value;
  return `${index || "—"}`.padStart(3) + "/" + `${total ?? "—"}`.padEnd(3);
});
const ranges = computed(() => {
  const { box } = sequence.value;
  return [{ arrow: "↔", name: "Pan", text: rangeText(box?.pan) }, { arrow: "↕", name: "Tilt", text: rangeText(box?.tilt) }];
});
</script>

<template>
  <section class="platform-strip ui-controls native-controls" aria-label="Pan-tilt platform">
    <div class="strip">
      <SequenceMap class="map" :box="sequence.box" :points="points" :cols="grid?.grid.cols ?? 1" :rows="grid?.grid.rows ?? 1" />
      <div class="side">
        <div class="line">
          <UiButton v-if="sequence.phase === 'limits'" class="run" icon="stop" title="Stop" :pending="stopping" @click="stop">Limits</UiButton>
          <UiButton v-else class="run" icon="crosshair" :title="blocks.limits ?? 'Find the angles both mirrors can follow'" :disabled="!!blocks.limits"
            @click="findLimits">Limits</UiButton>
          <UiNumberField v-model="step" class="step" label="Largest move" title="Largest move" unit="°" :min="0.1" :max="10" :step="0.5" :digits="1"
            :disabled="sequence.phase !== 'idle'" />
        </div>
        <div class="line">
          <UiButton v-if="sequence.phase === 'zigzag'" class="run" icon="stop" title="Stop" :pending="stopping" @click="stop">Grid</UiButton>
          <UiButton v-else class="run" icon="play" :title="blocks.grid ?? 'Sample the grid'" :disabled="!!blocks.grid" @click="runGrid">Grid</UiButton>
          <UiNumberField :model-value="shown.cols" @update:model-value="cols = $event" class="count" label="Columns" title="Columns" :min="1" :max="20" :step="1" :digits="0" :disabled="sequence.phase !== 'idle'" />
          <span class="times">×</span>
          <UiNumberField :model-value="shown.rows" @update:model-value="rows = $event" class="count" label="Rows" title="Rows" :min="1" :max="20" :step="1" :digits="0" :disabled="sequence.phase !== 'idle'" />
        </div>
        <div class="line status">
          <span class="platform" :class="platform.state" role="img" :title="platform.title" :aria-label="platform.title">
            <StateGlyph v-if="platform.state === 'ambiguous'" state="warning" :title="platform.title" />
            <UiIcon v-else name="crosshair" />
          </span>
          <StateGlyph :state="status.state" :title="status.title" />
          <span class="progress" title="Point">{{ progress }}</span>
          <span class="skips" :title="`${skipped} points skipped`">{{ skipped ? `×${skipped}` : "" }}</span>
          <span class="code" :title="fault?.message">{{ fault?.code }}</span>
        </div>
        <div v-for="range in ranges" :key="range.name" class="range" :title="range.name">
          <span>{{ range.arrow }}</span><span v-for="(end, i) in range.text" :key="i">{{ end }}</span>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.platform-strip { container-type: inline-size; inline-size: 100%; margin-block: 8px 0; font-size: 12px; }
.strip { display: grid; grid-template-columns: 116px minmax(0, 1fr); gap: 8px; }
.side { display: grid; align-content: space-between; }
.line { display: flex; align-items: center; gap: 4px; min-inline-size: 0; }
.run { inline-size: 74px; padding-inline: 6px; justify-content: start; }
.step { inline-size: 58px; }
.count { inline-size: 32px; }
.line :deep(.well) { gap: 1px; padding-inline: 5px; }
.times { color: var(--ui-muted); }
.status, .range { font: 11px/16px var(--ui-mono); white-space: pre; }
.platform { display: grid; color: var(--text-faint); }
.platform.present { color: var(--accent-bright); }
.platform.absent { opacity: .5; }
.progress { inline-size: 7ch; }
.skips { inline-size: 4ch; color: var(--danger-text); }
.code { min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; color: var(--danger-text); }
.range { display: grid; grid-template-columns: 2ch 6ch 6ch; gap: 1ch; line-height: 14px; font-variant-numeric: tabular-nums; }
.range span:first-child { color: var(--ui-muted); }
.range span + span { text-align: end; }
@container (max-width: 270px) {
  .strip { grid-template-columns: 84px minmax(0, 1fr); gap: 6px; }
  .side { align-content: start; row-gap: 1px; }
  .run { inline-size: 70px; padding-inline: 3px; gap: 3px; }
  .line :deep(.well) { padding-inline: 4px; }
  .line { gap: 2px; }
}
</style>
