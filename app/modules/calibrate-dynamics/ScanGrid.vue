<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script lang="ts">
/** An issue's measure as a short token: its first percentage, e.g. "Rings read 93 % …" → "93%". */
export function issueMeasure(issue: string) {
  const match = /(-?\d+(?:\.\d+)?)\s*%/.exec(issue);
  return match ? match[1] + "%" : "";
}
</script>

<script setup lang="ts">
import { computed } from "vue";
import FrameView from "@src/components/FrameView.vue";
import StateGlyph from "@src/components/StateGlyph.vue";
import type { CellReason, ScanCell } from "./procedure";
import { AXIS_COLOR, EYE_NAME, stepFrame, type DynamicsSession } from "./step-frame";
import { FLASHES_PER_BLOCK, LIVE_AXES, RINGS_PER_BLOCK, type Block, type LiveEye } from "./study";

const props = defineProps<{ session: DynamicsSession; blocks: readonly Block[]; cells: readonly ScanCell[];
  eyes: readonly LiveEye[]; canRerun: boolean; issues?: readonly string[];
  /** Square cells, packed to the top: the grid as a reference beside other figures. */
  square?: boolean }>();
/** Fit issues name a cell ("40 Hz Y · …") or a row ("L Y · …"). */
const issuesOf = (prefix: string) => (props.issues ?? []).filter(i => i.startsWith(prefix + " · ")).map(i => i.slice(prefix.length + 3));
const emit = defineEmits<{ rerun: [{ eye: LiveEye; block: number }] }>();

const reasons: Record<CellReason, string> = {
  clipped: "Clipped", saturated: "Saturated", "few-flashes": "Too few flashes", "few-rings": "Too few rings",
};
/** The cell's own words: short enough for the narrowest cell. */
const labels: Record<CellReason, string> = { clipped: "Clipped", saturated: "Saturated", "few-flashes": "Flashes", "few-rings": "Rings" };
const frequencies = computed(() => [...new Set(props.blocks.map(b => b.frequencyHz))]);
const rows = computed(() => props.eyes.flatMap(eye => LIVE_AXES.map(axis => ({ eye, axis,
  issue: issuesOf(`${eye} ${axis.toUpperCase()}`).join(" · ") || null,
  measure: issuesOf(`${eye} ${axis.toUpperCase()}`).map(issueMeasure).find(Boolean) ?? "",
  failed: issuesOf(`${eye} ${axis.toUpperCase()}`).some(i => i.startsWith("Ladder failed")),
  cells: frequencies.value.map(frequencyHz => {
    const block = props.blocks.findIndex(b => b.axis === axis && b.frequencyHz === frequencyHz);
    const cell = props.cells.find(c => c.eye === eye && c.block === block);
    const state = cell?.state ?? "pending";
    const title = `${frequencyHz} Hz ${axis.toUpperCase()} · ${cell?.flashes ?? 0}/${FLASHES_PER_BLOCK} flashes · ` +
      `${cell?.rings ?? 0}/${RINGS_PER_BLOCK} rings` + (cell?.reason ? " · " + reasons[cell.reason] : "") +
      (cell?.ringUnresolved ? " · trail too short against the still dot: fit from flashes only" : "") +
      (state !== "rejected" ? "" : props.canRerun ? " · click to re-run" : " · re-run after the step finishes");
    const issue = issuesOf(`${frequencyHz} Hz ${axis.toUpperCase()}`).join(" · ") || null;
    return { block, state, title: title + (issue ? " · Fit: " + issue : ""), reason: cell?.reason ?? null, flashesOnly: !!cell?.ringUnresolved, issue,
      mat: state === "pending" ? null : stepFrame(props.session, "cell" + block + eye) };
  }) }))));
/** Square cells as large as both the width and the height allow: the row labels and the rate header keep their room. */
const squareStyle = computed(() => {
  const columns = frequencies.value.length, count = rows.value.length, gap = 4;
  const side = `min((100cqw - ${AXIS_LABEL_CH}ch - ${columns * gap}px) / ${columns}, (100cqh - 1.4em - ${count * gap}px) / ${count})`;
  return { gridTemplateColumns: `${AXIS_LABEL_CH}ch repeat(${columns}, ${side})`, gridTemplateRows: `1.4em repeat(${count}, ${side})` };
});
/** Room for a row's label and its fit issue ("RX ⚠ 110%"). */
const AXIS_LABEL_CH = 10;
</script>

<template>
  <section class="scan" aria-label="Scan blocks">
    <div class="grid" :class="{ square }" :style="square ? squareStyle : { gridTemplateColumns: `auto repeat(${frequencies.length}, minmax(0, 1fr))`,
      gridTemplateRows: `auto repeat(${rows.length}, minmax(0, 1fr))` }">
      <span />
      <span v-for="hz in frequencies" :key="hz" class="hz">{{ hz }}</span>
      <template v-for="row in rows" :key="row.eye + row.axis">
        <span class="axis" :title="row.issue ? 'Fit: ' + row.issue : undefined">
          <span :style="{ color: AXIS_COLOR[row.eye][row.axis] }">{{ EYE_NAME[row.eye][0] }}{{ row.axis.toUpperCase() }}</span>
          <span class="issue" :class="{ hidden: !row.issue }"><StateGlyph :state="row.failed ? 'fault' : 'warning'" :size="11" /><span class="measure">{{ row.measure }}</span></span>
        </span>
        <button v-for="c in row.cells" :key="c.block" type="button" :class="['cell', c.state, { flashes: c.flashesOnly && c.state === 'good' }]" :title="c.title"
          :disabled="!(canRerun && c.state === 'rejected')" :aria-label="c.title"
          @click="emit('rerun', { eye: row.eye, block: c.block })">
          <FrameView class="thumb" :mat="c.mat" :fullscreen="false" :overlay="false">
            <template #empty><span class="empty" /></template>
          </FrameView>
          <span v-if="c.reason" class="reason">{{ labels[c.reason] }}</span>
          <span v-else-if="c.flashesOnly" class="flashes-only">flashes</span>
          <StateGlyph v-if="c.state !== 'pending'" class="badge" :state="c.issue && c.state === 'good' ? 'warning' : c.state === 'good' ? 'ok' : c.state === 'running' ? 'pending' : 'fault'" :size="11" />
        </button>
      </template>
    </div>
  </section>
</template>

<style scoped>
.scan { height: 100%; min-height: 0; container-type: size; }
.grid { display: grid; gap: 4px; align-items: stretch; height: 100%; min-height: 0; }
.hz { text-align: center; color: var(--text-muted); font-variant-numeric: tabular-nums; }
.axis { display: inline-flex; align-items: center; gap: 3px; padding-right: 4px; align-self: center; }
.issue { display: inline-flex; align-items: center; gap: 2px; color: var(--warn); font-size: var(--fs-xs); }
.issue.hidden { visibility: hidden; }
.measure { inline-size: 4ch; font-variant-numeric: tabular-nums; }
.grid.square { height: auto; align-content: start; justify-content: center; }
.cell { position: relative; padding: 0; min-height: 0; min-width: 0; border: 0; border-radius: 3px; background: var(--bg-canvas);
  box-shadow: inset 0 0 0 1.5px var(--border); cursor: default; overflow: hidden; }
.cell.running { box-shadow: inset 0 0 0 1.5px var(--accent-bright); animation: pulse 1s ease-in-out infinite alternate; }
@keyframes pulse { to { box-shadow: inset 0 0 0 3px var(--accent-bright); } }
@media (prefers-reduced-motion: reduce) { .cell.running { animation: none; box-shadow: inset 0 0 0 3px var(--accent-bright); } }
.badge { position: absolute; top: 3px; right: 3px; padding: 1px; border-radius: 50%; background: var(--bg-canvas); }
.cell.good { box-shadow: inset 0 0 0 1.5px var(--ok); }
.cell.rejected { box-shadow: none; outline: 2px dashed var(--danger); outline-offset: -2px; }
.cell.flashes { box-shadow: none; outline: 1.5px dotted var(--ok); outline-offset: -1.5px; }
.cell:not(:disabled) { cursor: pointer; }
.cell:not(:disabled):hover { box-shadow: inset 0 0 0 2px var(--danger), 0 0 0 2px var(--tint-4); }
.thumb { position: absolute !important; inset: 2px; margin: 0 !important; height: auto !important; pointer-events: none;
  background: var(--bg-canvas) !important; outline: none !important; }
.empty { position: absolute; inset: 0; }
.flashes-only { position: absolute; inset: auto 0 0; padding: 1px 3px; color: var(--text-muted); font-size: var(--fs-xs); text-align: center; }
.reason { position: absolute; inset: auto 0 0; padding: 1px 2px; background: var(--danger-bg); color: var(--danger-text);
  font-size: var(--fs-xs); text-align: center; white-space: nowrap; }
</style>
