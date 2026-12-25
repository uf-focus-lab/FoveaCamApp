<!--
  The calibration run on one screen: what the operator does next, what each camera sees, how well each quantity is
  known, and what Apply would save. Shows only what it is given.
  spec: docs/spec/application/calibrate-rig.md#the-window
-->
<script setup lang="ts">
import { computed, reactive } from "vue";
import { THEME } from "@lib/camera-config";
import type { StatusView } from "@lib/motion-status";
import type { ConnectorState } from "@lib/connector/types";
import type { CanvasStatus, TeleCanvasStatus, TeleCanvasTarget } from "@lib/telecanvas";
import type { Size } from "@lib/telecanvas-peer";
import type { StreamPayload } from "@lib/orchestrator/client";
import CopyButton from "@src/connector/CopyButton.vue";
import CanvasReadout from "@src/components/telecanvas/CanvasReadout.vue";
import MotionStatusTag from "@src/components/MotionStatusTag.vue";
import PendingWrites from "@src/components/PendingWrites.vue";
import StateGlyph from "@src/components/StateGlyph.vue";
import StreamView from "@src/components/StreamView.vue";
import UiButton from "@src/ui/UiButton.vue";
import UiNumberField from "@src/ui/UiNumberField.vue";
import { STATUS_TONE } from "@src/ui/status";
import "@src/ui/native-controls.css";
import CoverageMap from "./CoverageMap.vue";
import { MAX_PLACEMENTS, type RigApply, type RigFault, type RigPlatform, type RigRun, type RigSeen } from "./contract";
import { applyBlock, applyTitle, changeRows, chips, countOf, displayFault, doing, dotPath, PINNED_AT, pinnedOf, platformOf, quantityRows, scaleOf, steps } from "./view";

const props = defineProps<{
  telemetry: { blocked: RigFault | null; motion_status: StatusView | null; platform: RigPlatform; run: RigRun; seen: RigSeen; apply: RigApply | null };
  streams: { L: StreamPayload | null; C: StreamPayload | null; R: StreamPayload | null };
  display: { target: TeleCanvasTarget; host: TeleCanvasStatus; canvas: CanvasStatus; connector: ConnectorState; showing: boolean };
  /** The last button press failed. */
  refused: RigFault | null;
  pending: "start" | "stop" | "next" | "apply" | null;
  pendingWrites: number;
}>();
const emit = defineEmits<{ start: []; stop: []; next: []; apply: []; panel: [size: Size | null]; showTarget: []; clearTarget: [] }>();
/** 0 = the session's own choice. */
const placements = defineModel<number>("placements", { required: true });

const run = computed(() => props.telemetry.run);
const running = computed(() => run.value.phase !== "idle");
const now = computed(() => doing(props.telemetry, displayFault(props.display.canvas), props.refused));
const platform = computed(() => platformOf(props.telemetry.platform, run.value));
const scale = computed(() => scaleOf(run.value, props.display.canvas));
const faults = computed(() => chips(run.value));
const parts = computed(() => steps(run.value));
const defaultPlacements = computed(() => (props.telemetry.platform.state === "absent" ? "6" : "3"));

const fact = (v: number | null | undefined, digits: number, unit: string) => (v == null ? "—" : v.toFixed(digits)) + ` ${unit}`;
const reading = computed(() => run.value.result?.reading ?? run.value.preview);
const holdout = computed(() => run.value.result?.holdout);

const ROLES = ["L", "C", "R"] as const;
const SIDE = { L: "Left fovea", C: "Wide", R: "Right fovea" };
const columns = computed(() => ROLES.map(role => {
  const rows = quantityRows(run.value, role), { dots, targetDots, exposureUs, bloomPx, coverage } = run.value;
  return {
    role, rows, pinned: pinnedOf(rows), path: dotPath(props.telemetry.seen[role]),
    dots: dots[role], few: dots[role] !== null && dots[role]! < 8,
    of: role === "C" ? targetDots : null, exposure: fact(exposureUs[role] === null ? null : exposureUs[role]! / 1000, 1, "ms"), bloom: fact(bloomPx[role], 2, "px"),
    counts: coverage && (role === "C" ? coverage.sensor : coverage.travel[role]),
  };
}));

const changes = computed(() => changeRows(props.telemetry.apply));
const applyBlocked = computed(() => applyBlock(run.value, props.telemetry.apply));

const cells = reactive<{ [role: string]: { width: number; height: number } }>({});
const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(entries => {
  for (const { target, contentRect } of entries) cells[(target as HTMLElement).dataset.role!] = { width: contentRect.width, height: contentRect.height };
});
const observe = (el: unknown) => { if (el instanceof HTMLElement) observer?.observe(el); };
/** The largest 4:3 that fits. */
function fit(role: string) {
  const { width, height } = cells[role] ?? { width: 0, height: 0 }, w = Math.floor(Math.min(width, height * 4 / 3));
  return { inlineSize: `${w}px`, blockSize: `${Math.floor(w * 3 / 4)}px` };
}
</script>

<template>
  <section class="rig-panel ui-controls native-controls" aria-label="Rig calibration">
    <header class="bar">
      <!-- One button for both, so that the keyboard focus stays on it. -->
      <UiButton class="run" :class="{ active: running }" :icon="running ? 'stop' : 'play'" :variant="!running && !telemetry.blocked && !telemetry.apply ? 'primary' : 'default'"
        :disabled="!running && !!telemetry.blocked" :pending="pending === 'start' && !running || pending === 'stop'"
        :title="running ? run.phase === 'solving' ? 'End the solve' : 'End the capture and solve what it has' : telemetry.blocked ? `${telemetry.blocked.code} · ${telemetry.blocked.message}` : 'Capture, then solve the whole rig'"
        @click="running ? emit('stop') : emit('start')">{{ running ? "Stop" : "Start" }}</UiButton>
      <UiButton class="run" icon="check" :variant="run.phase === 'waiting' ? 'primary' : 'default'" :disabled="run.phase !== 'waiting'" :pending="pending === 'next'"
        title="The display stands still in its new place" @click="emit('next')">Continue</UiButton>
      <UiNumberField v-model="placements" class="placements" label="Placements" title="Places the display is put at" :min="1" :max="MAX_PLACEMENTS" :step="1" :digits="0"
        :empty-value="0" :placeholder="defaultPlacements" :disabled="running" />
      <span class="now" :class="now.state" :title="now.title" role="status">
        <StateGlyph :state="now.state" :title="now.title" :size="16" />
        <span class="doing">{{ now.label }}</span>
        <code class="code">{{ now.code }}</code>
      </span>
      <span class="progress">
        <span class="steps" aria-hidden="true"><i v-for="(part, i) in parts" :key="i" :class="part.state"><b :style="{ inlineSize: part.fill * 100 + '%' }"></b></i></span>
        <span class="counts"><span title="Placement">{{ countOf(run.placement) }}</span><span title="Pose">{{ countOf(run.pose) }}</span><span title="Visit">{{ countOf(run.visit) }}</span></span>
      </span>
    </header>

    <div class="facts">
      <span class="fact platform" :title="platform.title"><StateGlyph :state="platform.state" :title="platform.title" :size="12" /><span class="clip">{{ platform.label }}</span><code v-if="platform.code" class="fault clip">{{ platform.code }}</code></span>
      <span class="fact scale" :title="scale.title"><StateGlyph :state="scale.state" :title="scale.title" :size="12" />mm: {{ scale.label }}</span>
      <span class="fact" title="What the dots miss the model by, in standard deviations; about 1 when it fits">fit {{ fact(reading?.residual, 2, "σ") }}</span>
      <span class="fact" :title="`${holdout?.poses ?? 'No'} poses the solve did not see, predicted from it: foveae and wide camera`">check {{ fact(holdout?.foveaMrad, 3, "mrad") }} {{ fact(holdout?.widePx, 2, "px") }}</span>
      <span class="chips" :title="faults.map(f => `${f.code}: ${f.title}`).join('\n') || undefined">
        <code v-for="chip in faults" :key="chip.code + chip.count" class="chip" :style="{ color: STATUS_TONE[chip.state] }" :title="chip.title"><StateGlyph :state="chip.state" :title="chip.title" :size="12" />{{ chip.code }}{{ chip.count === null ? "" : ` ×${chip.count}` }}</code>
      </span>
      <span class="evidence" :class="{ none: !run.evidence }" :title="run.evidence ? `${run.evidence.path}\n${(run.evidence.bytes / 1e6).toFixed(1)} MB` : 'Where the detections are written'">
        <bdi>{{ run.evidence?.path ?? "—" }}</bdi></span>
      <CopyButton :text="run.evidence?.path ?? ''" title="Copy the evidence path" :disabled="!run.evidence" />
    </div>

    <div class="cameras">
      <article v-for="c in columns" :key="c.role" :style="{ '--role': THEME[c.role] }">
        <div :ref="observe" class="stage" :data-role="c.role">
          <StreamView :style="fit(c.role)" :payload="streams[c.role]" :theme="THEME[c.role]">
            <path v-if="c.path" class="dots halo" :d="c.path" /><path v-if="c.path" class="dots" :d="c.path" />
          </StreamView>
        </div>
        <div class="strip">
          <CoverageMap v-if="c.role === 'C'" :counts="c.counts" :cols="16" :rows="12" :enough="40" :color="THEME.C" title="Dots over the wide sensor" />
          <CoverageMap v-else :counts="c.counts" :cols="8" :rows="8" :enough="4" :color="THEME[c.role]" title="Visits over the mirror's ±155 V" />
          <dl>
            <div class="name"><dt>{{ c.role }}</dt><dd><MotionStatusTag v-if="c.role !== 'C'" :status="telemetry.motion_status" /></dd></div>
            <div :title="`${SIDE[c.role]}: dots in the last picture${c.of ? ', of the whole target' : ''}`"><dt>dots</dt><dd><StateGlyph v-if="c.few" state="warning" title="Too few dots" :size="12" />{{ c.dots ?? "—" }}<small v-if="c.role === 'C'">/{{ c.of ?? "—" }}</small></dd></div>
            <div title="Exposure"><dt>exp</dt><dd>{{ c.exposure }}</dd></div>
            <div title="How far the dots move at half the exposure"><dt>bloom</dt><dd>{{ c.bloom }}</dd></div>
          </dl>
          <span class="tally" title="Quantities pinned">{{ c.pinned }}<StateGlyph :state="c.pinned.split('/')[0] === c.pinned.split('/')[1] ? 'ok' : 'idle'" title="Quantities pinned" :size="12" /></span>
        </div>
        <div class="table">
          <div v-for="row in c.rows" :key="row.name" class="row" :class="row.verdict ?? 'none'" :title="row.title">
            <span class="label">{{ row.label }}</span>
            <span class="quality" aria-hidden="true" :style="{ '--at': PINNED_AT * 100 + '%' }"><b v-if="row.quality !== null" :class="row.state" :style="{ inlineSize: Math.max(row.quality * 100, 2) + '%' }"></b></span>
            <span class="value">{{ row.value }}</span>
            <span class="sigma">{{ row.sigma }}</span>
            <span class="unit">{{ row.unit }}</span>
            <StateGlyph :state="row.state" :title="row.title" :size="11" />
          </div>
        </div>
      </article>
    </div>

    <footer>
      <CanvasReadout v-bind="display" compact :locked="running" @panel="emit('panel', $event)" @show-target="emit('showTarget')" @clear-target="emit('clearTarget')" />
      <div class="save">
        <div class="changes">
          <div v-for="row in changes" :key="row.name" class="change" :class="{ writes: row.writes }" :title="row.title">
            <span class="label">{{ row.label }}</span>
            <span class="value from">{{ row.from }}</span>
            <span class="arrow">{{ row.writes ? "→" : "" }}</span>
            <span class="value to">{{ row.to }}</span>
            <StateGlyph :state="row.writes ? 'ok' : 'idle'" :title="row.title" :size="11" />
          </div>
        </div>
        <div class="press">
          <UiButton icon="check" :variant="applyBlocked ? 'default' : 'primary'" :disabled="!!applyBlocked" :pending="pending === 'apply'" :title="applyBlocked ?? applyTitle(telemetry.apply)" @click="emit('apply')">Apply</UiButton>
          <PendingWrites :count="pendingWrites" />
        </div>
      </div>
    </footer>
  </section>
</template>

<style scoped>
.rig-panel { container-type: inline-size; display: flex; flex-direction: column; block-size: 100%; min-block-size: 0; overflow: hidden; font-size: 12px; color: var(--text); font-variant-numeric: tabular-nums; }
code, .row, .change, .counts, dl, .tally { font-family: var(--ui-mono); }
.clip, .code { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-inline-size: 0; }

.bar { flex: 0 0 40px; box-sizing: border-box; display: flex; align-items: center; gap: 6px; padding-inline: 8px; border-block-end: 1px solid var(--border); }
.run { inline-size: 96px; justify-content: start; }
.run.active { border-color: var(--text); }
.placements { flex: none; inline-size: 62px; }
.now { flex: 1; min-inline-size: 0; display: flex; align-items: center; gap: 7px; margin-inline-start: 6px; white-space: nowrap; }
.doing { font-size: 15px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; }
.now.fault .doing, .now.fault .code { color: var(--danger-text); }
.now.warning .doing, .now.warning .code { color: var(--warn); }
.code { color: var(--text-dim); }
.progress { flex: none; display: flex; align-items: center; gap: 8px; }
.steps { display: flex; gap: 2px; inline-size: 150px; }
.steps i { flex: 1; block-size: 8px; background: var(--ui-surface); overflow: hidden; }
.steps b { display: block; block-size: 100%; background: var(--text-muted); }
.steps .now { outline: 1px solid var(--text-muted); }
.steps .wait { outline: 1px dashed var(--decide); }
.steps .now b { background: var(--accent-bright); }
.counts { display: flex; }
.counts span { inline-size: 5.5ch; text-align: end; }

.facts { flex: 0 0 22px; min-block-size: 0; box-sizing: border-box; display: flex; align-items: center; gap: 14px; padding-inline: 8px; white-space: nowrap; color: var(--text-muted); border-block-end: 1px solid var(--border); }
.fact { flex: none; display: flex; align-items: center; gap: 5px; }
.platform { inline-size: 184px; }
.platform .fault { flex: none; max-inline-size: 16ch; }
.scale { inline-size: 104px; }
.fault { color: var(--danger-text); }
.chips { flex: 1 1 auto; min-inline-size: 0; display: flex; gap: 10px; overflow: hidden; }
.chip { flex: none; display: inline-flex; align-items: center; gap: 3px; }
.evidence { flex: 0 1000 190px; min-inline-size: 60px; overflow: hidden; text-overflow: ellipsis; direction: rtl; text-align: end; }
.evidence.none { color: var(--text-faint); }

.cameras { flex: 1; display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); min-block-size: 0; }
article { display: grid; grid-template-rows: minmax(0, 1fr) 62px auto; min-block-size: 0; min-inline-size: 0; }
article + article { border-inline-start: 1px solid var(--border); }
.stage { min-block-size: 0; overflow: hidden; display: grid; place-items: center; }
.dots { fill: none; stroke: var(--role); stroke-width: 3px; stroke-linecap: round; vector-effect: non-scaling-stroke; }
.dots.halo { stroke: #000; stroke-width: 5px; opacity: .6; }
.strip { display: flex; gap: 8px; padding: 4px 8px; border-block-start: 2px solid var(--role); overflow: hidden; }
dl { flex: 1; min-inline-size: 0; }
dl div { display: flex; gap: 6px; line-height: 13.5px; }
dt { inline-size: 5ch; color: var(--text-dim); }
.name dt { color: var(--role); font-weight: 700; }
dd { white-space: nowrap; display: flex; align-items: center; gap: 3px; font-size: 11px; }
small { color: var(--text-dim); font-size: inherit; }
.tally { align-self: end; display: flex; align-items: center; gap: 4px; color: var(--text-muted); }
.table { padding: 2px 8px 3px; border-block-start: 1px solid var(--border); }
.row { display: grid; grid-template-columns: 8ch minmax(16px, 1fr) 8ch 7ch 6ch 11px; align-items: center; gap: 5px; block-size: 14px; font-size: 11px; line-height: 14px; white-space: nowrap; }
.label { color: var(--text-muted); overflow: hidden; }
.value, .sigma { text-align: end; }
.sigma, .unit { color: var(--text-dim); }
.row.weak .value, .row.inconsistent .value, .row.unobservable .value, .row.none .value { color: var(--text-dim); }
.quality { position: relative; block-size: 6px; background: var(--ui-surface); }
.quality::after { content: ""; position: absolute; inset-block: -2px; inset-inline-start: var(--at); inline-size: 1px; background: var(--text-muted); }
.quality b { display: block; block-size: 100%; background: var(--text-faint); }
.quality .ok { background: var(--ok); }
.quality .warning { background: var(--warn); }

footer { flex: 0 0 126px; box-sizing: border-box; display: grid; grid-template-columns: minmax(0, 1.1fr) minmax(0, 1fr); border-block-start: 1px solid var(--border-strong); min-block-size: 0; }
footer > * { padding: 4px 8px; min-inline-size: 0; }
.save { display: flex; gap: 8px; border-inline-start: 1px solid var(--border); }
.changes { flex: 1; min-inline-size: 0; display: grid; grid-template: repeat(8, 14px) / repeat(2, minmax(0, 1fr)); grid-auto-flow: column; column-gap: 12px; }
.change { display: grid; grid-template-columns: 7ch minmax(0, 1fr) 1ch minmax(0, 1fr) 11px; gap: 3px; align-items: center; font-size: 11px; line-height: 14px; white-space: nowrap; color: var(--text-dim); }
.change.writes .to { color: var(--text); }
.change:not(.writes) .to { text-decoration: line-through; text-decoration-color: var(--text-faint); }
.press { flex: none; display: flex; flex-direction: column; align-items: center; gap: 6px; }

@container (max-width: 1000px) {
  .run { inline-size: 86px; padding-inline: 6px; }
  .steps { inline-size: 84px; }
  .doing { font-size: 13px; }
  .facts { flex-basis: 38px; flex-wrap: wrap; gap: 0 10px; align-content: center; font-size: 11px; line-height: 17px; }
  .chips { order: 1; flex: 1 0 100%; block-size: 15px; }
  .platform { inline-size: 150px; }
  .scale { inline-size: 98px; }
  footer { flex-basis: 112px; grid-template-columns: 444px minmax(0, 1fr); }
  footer > * { padding-block: 3px; }
  .changes { grid-template-rows: repeat(8, 13px); }
  .change { line-height: 13px; }
  .save { gap: 5px; padding-inline: 6px; }
  .evidence { flex: 1 1 60px; }
  .row { grid-template-columns: 8ch minmax(12px, 1fr) 7ch 7ch 6ch 11px; gap: 3px; font-size: 10px; }
  .change { font-size: 10px; grid-template-columns: 6ch minmax(0, 1fr) 1ch minmax(0, 1fr) 10px; gap: 1px; }
  .changes { column-gap: 8px; }
}
</style>
