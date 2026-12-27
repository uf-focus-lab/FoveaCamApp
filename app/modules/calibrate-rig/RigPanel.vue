<!--
  The calibration run on one screen: what the operator does next, what each camera sees, how well each quantity is
  known, and what Apply would save. Shows only what it is given.
  spec: docs/spec/application/calibrate-rig.md#the-window
-->
<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, watch } from "vue";
import { useArmed } from "@src/connector/arm";
import { THEME } from "@lib/camera-config";
import type { StatusView } from "@lib/motion-status";
import type { ConnectorState } from "@lib/connector/types";
import type { CanvasStatus, TeleCanvasStatus, TeleCanvasTarget } from "@lib/telecanvas";
import type { Size } from "@lib/telecanvas-peer";
import type { FrameFeed } from "@lib/orchestrator/client";
import CopyButton from "@src/connector/CopyButton.vue";
import CanvasReadout from "@src/components/telecanvas/CanvasReadout.vue";
import MotionStatusTag from "@src/components/MotionStatusTag.vue";
import PendingWrites from "@src/components/PendingWrites.vue";
import StateGlyph from "@src/components/StateGlyph.vue";
import StreamView from "@src/components/StreamView.vue";
import UiButton from "@src/ui/UiButton.vue";
import UiIcon from "@src/ui/UiIcon.vue";
import UiNumberField from "@src/ui/UiNumberField.vue";
import { STATUS_TONE } from "@src/ui/status";
import "@src/ui/native-controls.css";
import CoverageMap from "./CoverageMap.vue";
import { MAX_PLACEMENTS, type RigApply, type RigFault, type RigPlatform, type RigRun, type RigSaved, type RigSeen } from "./contract";
import { changeRows, checkOf, chips, countOf, displayFault, doing, dotPath, fitOf, midway, PINNED_AT, pinnedOf, platformOf, quantityRows, saveMark, saveOf, scaleOf, startBlock, steps, undoOf } from "./view";

const props = defineProps<{
  telemetry: { blocked: RigFault | null; motion_status: StatusView | null; platform: RigPlatform; run: RigRun; seen: RigSeen; apply: RigApply | null; saved: RigSaved | null };
  streams: { L: FrameFeed | null; C: FrameFeed | null; R: FrameFeed | null };
  display: { target: TeleCanvasTarget; host: TeleCanvasStatus; canvas: CanvasStatus; connector: ConnectorState; showing: boolean };
  /** The last button press failed. */
  refused: RigFault | null;
  pending: "start" | "stop" | "next" | "apply" | "revert" | "resend" | null;
  pendingWrites: number;
}>();
const emit = defineEmits<{ start: []; stop: []; next: []; apply: []; revert: []; resend: []; panel: [size: Size | null]; showTarget: []; clearTarget: [] }>();
/** 0 = the session's own choice. */
const placements = defineModel<number>("placements", { required: true });

const run = computed(() => props.telemetry.run);
const running = computed(() => run.value.phase !== "idle");
const now = computed(() => doing(props.telemetry, props.display.canvas, props.refused));
const platform = computed(() => platformOf(props.telemetry.platform, run.value));
const scale = computed(() => scaleOf(run.value, props.display.canvas));
const faults = computed(() => chips(run.value));
const parts = computed(() => steps(run.value));
const defaultPlacements = computed(() => (props.telemetry.platform.state === "absent" ? "6" : "3"));

const fact = (v: number | null | undefined, digits: number, unit: string) => (v == null ? "—" : v.toFixed(digits)) + ` ${unit}`;
const facts = computed(() => [{ name: "fit", ...fitOf(run.value) }, { name: "check", ...checkOf(run.value) }]);

const ROLES = ["L", "C", "R"] as const;
const SIDE = { L: "Left fovea", C: "Wide", R: "Right fovea" };
const columns = computed(() => ROLES.map(role => {
  const rows = quantityRows(run.value, role, props.telemetry.apply), { dots, targetDots, exposureUs, bloomPx, coverage } = run.value;
  return {
    role, rows, pinned: pinnedOf(rows), path: dotPath(props.telemetry.seen[role]),
    dots: dots[role], few: dots[role] !== null && dots[role]! < 8,
    of: role === "C" ? targetDots : null, exposure: fact(exposureUs[role] === null ? null : exposureUs[role]! / 1000, 1, "ms"), bloom: fact(bloomPx[role], 2, "px"),
    counts: coverage && (role === "C" ? coverage.sensor : coverage.travel[role]),
  };
}));

const changes = computed(() => changeRows(props.telemetry.apply, props.telemetry.saved));
const save = computed(() => saveOf(props.telemetry));
const undo = computed(() => undoOf(props.telemetry));
const mark = computed(() => saveMark(props.telemetry));
/** The display can be seen and the mirrors can move. */
const clear = computed(() => run.value.phase === "waiting" && props.telemetry.motion_status?.kind !== "halted" && !displayFault(props.display.canvas));
const owed = computed(() => save.value.action === "resend" || props.telemetry.saved?.controller === "pending");

/** What loses something takes a second press. */
const { armed, press } = useArmed();
const blocked = computed(() => startBlock(props.telemetry.blocked, props.display.canvas));
const unsaved = computed(() => { const { apply } = props.telemetry; return !!apply && !apply.fault && !apply.saved; });
const startTitle = computed(() => running.value ? run.value.phase === "solving" ? "End the solve" : "End the capture and solve what it has"
  : blocked.value ? `${blocked.value.code} · ${blocked.value.message}` : armed.value === "start" ? "The result is not saved: press again to discard it" : "Capture, then solve the whole rig");
function startOrStop() {
  if (running.value) emit("stop");
  else if (press("start", unsaved.value)) emit("start");
}
function applyOrResend() {
  if (save.value.action === "resend") emit("resend");
  else emit("apply");
}
const revert = () => { if (press("revert", true)) emit("revert"); };

/** The chips that found no room in their line; a code is never cut. */
const chipRow = ref<HTMLElement | null>(null), hidden = ref(0);
const countHidden = () => { const all = Array.from(chipRow.value?.children ?? []) as HTMLElement[]; hidden.value = all.filter(chip => chip.offsetTop > all[0]!.offsetTop).length; };
const rowObserver = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(countHidden);
watch(chipRow, el => { if (el) rowObserver?.observe(el); });
watch(faults, countHidden, { flush: "post" });
onBeforeUnmount(() => rowObserver?.disconnect());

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
      <UiButton class="run" :class="{ active: running, armed: !running && armed === 'start' }" :icon="running ? 'stop' : 'play'" :variant="!running && !blocked && !telemetry.apply && !owed ? 'primary' : 'default'"
        :disabled="!running && !!blocked" :pending="pending === 'start' && !running || pending === 'stop'"
        :title="startTitle" @click="startOrStop">{{ running ? "Stop" : armed === "start" ? "Discard?" : "Start" }}</UiButton>
      <UiButton class="run" icon="check" :variant="clear ? 'primary' : 'default'" :disabled="!clear" :pending="pending === 'next'"
        :title="run.phase !== 'waiting' ? 'No run waits' : !clear || midway(run.next) ? now.title : 'The display stands still in its new place'" @click="emit('next')">{{ run.phase === "waiting" && run.repeat ? "Repeat" : "Continue" }}</UiButton>
      <span class="places" title="Places the display is put at"><UiIcon name="monitor" />×</span>
      <UiNumberField v-model="placements" class="placements" label="Placements" title="Places the display is put at" :min="1" :max="MAX_PLACEMENTS" :step="1" :digits="0"
        :empty-value="0" :placeholder="defaultPlacements" :disabled="running" />
      <span class="now" :class="now.state" :title="now.title" role="status">
        <StateGlyph :state="now.state" :title="now.title" :size="16" />
        <span class="doing">{{ now.label }}</span>
        <code class="code"><template v-for="(part, i) in now.code.split('_')" :key="i"><template v-if="i">_<wbr></template>{{ part }}</template></code>
      </span>
      <span class="progress">
        <span class="steps" aria-hidden="true"><i v-for="(part, i) in parts" :key="i" :class="part.state"><b :style="{ inlineSize: part.fill * 100 + '%' }"></b></i></span>
        <span class="counts"><span title="Placement of the display"><UiIcon name="monitor" :size="12" />{{ countOf(run.placement) }}</span><span title="Pose of this placement"><UiIcon name="camera" :size="12" />{{ countOf(run.pose) }}</span><span title="Mirror visit of this pose"><UiIcon name="crosshair" :size="12" />{{ countOf(run.visit) }}</span></span>
      </span>
    </header>

    <div class="facts">
      <span class="fact platform" :title="platform.title"><StateGlyph :state="platform.state" :title="platform.title" :size="12" /><span class="clip">{{ platform.label }}</span><code v-if="platform.code" :class="platform.state">{{ platform.code }}</code></span>
      <span class="fact scale" :title="scale.title"><StateGlyph :state="scale.state" :title="scale.title" :size="12" />mm: {{ scale.label }}</span>
      <span v-for="f in facts" :key="f.name" class="fact" :class="[f.name, f.state]" :title="f.title"><StateGlyph :state="f.state" :title="f.title" :size="12" />{{ f.name }} {{ f.text }}</span>
      <span class="chips" :title="faults.map(f => `${f.code}: ${f.title}`).join('\n') || undefined">
        <span ref="chipRow" class="shown"><code v-for="chip in faults" :key="chip.code + chip.count" class="chip" :style="{ color: STATUS_TONE[chip.state] }" :title="chip.title"><StateGlyph :state="chip.state" :title="chip.title" :size="12" />{{ chip.code }}<b v-if="chip.count !== null">×{{ chip.count }}</b></code></span>
        <code class="more" :title="faults.slice(-hidden || faults.length).map(f => `${f.code}: ${f.title}`).join('\n')">{{ hidden ? `+${hidden}` : "" }}</code>
      </span>
      <span class="evidence" :class="{ none: !run.evidence }" :title="run.evidence ? `${run.evidence.path}\n${(run.evidence.bytes / 1e6).toFixed(1)} MB` : 'Where the detections are written'">
        <bdi>{{ run.evidence?.path ?? "—" }}</bdi></span>
      <CopyButton :text="run.evidence?.path ?? ''" title="Copy the evidence path" :disabled="!run.evidence" />
    </div>

    <div class="cameras">
      <article v-for="c in columns" :key="c.role" :style="{ '--role': THEME[c.role] }">
        <div :ref="observe" class="stage" :data-role="c.role">
          <!-- `flush`: no room for a title above, which would push the picture out below. -->
          <StreamView flush :style="fit(c.role)" :feed="streams[c.role]" :theme="THEME[c.role]">
            <path v-if="c.path" class="dots halo" :d="c.path" /><path v-if="c.path" class="dots" :d="c.path" />
          </StreamView>
        </div>
        <div class="strip">
          <CoverageMap v-if="c.role === 'C'" :counts="c.counts" :cols="16" :rows="12" :enough="40" :color="THEME.C" title="Dots over the wide sensor" />
          <CoverageMap v-else :counts="c.counts" :cols="8" :rows="8" :enough="4" :color="THEME[c.role]" title="Visits over the mirror's ±155 V" />
          <dl>
            <div class="name"><dt>{{ c.role }}</dt><dd><MotionStatusTag v-if="c.role !== 'C'" :status="telemetry.motion_status?.kind === 'halted' ? telemetry.motion_status : null" /></dd></div>
            <div :title="`${SIDE[c.role]}: dots in the last picture${c.of ? ', of the whole target' : ''}`"><dt>dots</dt><dd><StateGlyph v-if="c.few" state="warning" title="Too few dots" :size="12" />{{ c.dots ?? "—" }}<small v-if="c.role === 'C'">/{{ c.of ?? "—" }}</small></dd></div>
            <div title="Exposure"><dt>exp</dt><dd>{{ c.exposure }}</dd></div>
            <div title="How far the dots move at half the exposure"><dt>bloom</dt><dd>{{ c.bloom }}</dd></div>
          </dl>
          <span class="tally" title="Quantities pinned">{{ c.pinned }}<StateGlyph :state="c.pinned.split('/')[0] === c.pinned.split('/')[1] ? 'ok' : 'idle'" title="Quantities pinned" :size="12" /></span>
        </div>
        <div class="table">
          <div v-for="row in c.rows" :key="row.name" class="row" :class="[row.verdict ?? 'none', { held: row.held, carried: row.carried }]" :title="row.title">
            <span class="mark"><UiIcon v-if="row.held" name="lock" :size="10" /></span>
            <span class="label">{{ row.label }}</span>
            <span class="quality" :class="{ hollow: row.carried }" aria-hidden="true" :style="{ '--at': PINNED_AT * 100 + '%' }"><b v-if="row.quality !== null" :class="row.state" :style="{ inlineSize: Math.max(row.quality * 100, 2) + '%' }"></b></span>
            <span class="value">{{ row.value }}</span>
            <span class="sigma">{{ row.sigma }}</span>
            <span class="unit">{{ row.unit }}</span>
            <StateGlyph :class="{ unmarked: row.carried }" :state="row.state" :icon="row.verdict === 'inconsistent' ? 'unlink' : undefined" :title="row.title" :size="11" />
          </div>
        </div>
      </article>
    </div>

    <footer>
      <CanvasReadout v-bind="display" compact :locked="running" @panel="emit('panel', $event)" @show-target="emit('showTarget')" @clear-target="emit('clearTarget')" />
      <div class="save">
        <div class="changes">
          <div v-for="row in changes" :key="row.name" class="change" :class="[row.use, row.state, { aim: row.name.endsWith('.pointing') }]" :title="row.title">
            <span class="label">{{ row.name.endsWith(".pointing") ? `${row.label} ${row.unit}` : row.label }}</span>
            <span class="value from">{{ row.from }}</span>
            <span class="arrow">{{ row.use === "writes" || row.use === "derived" ? "→" : row.use === "same" ? "=" : "" }}</span>
            <span class="value to">{{ row.to }}</span>
            <StateGlyph :class="{ unmarked: row.state === 'idle' && (row.use === 'derived' || row.use === 'same') }" :state="row.state" :title="row.title" :size="11" />
          </div>
        </div>
        <div class="press">
          <UiButton class="keep" :icon="save.action === 'resend' ? 'refresh' : 'check'" :variant="save.primary ? 'primary' : 'default'" :disabled="!!save.block"
            :pending="pending === 'apply' || pending === 'resend'" :title="save.block ?? save.title" @click="applyOrResend">{{ save.label }}</UiButton>
          <UiButton class="keep" :class="{ armed: armed === 'revert' }" icon="reset" :disabled="!!undo.block"
            :pending="pending === 'revert'" :title="undo.block ?? (armed === 'revert' ? `Press again to go back\n${undo.title}` : undo.title)" @click="revert">{{ armed === "revert" ? "Revert?" : undo.label }}</UiButton>
          <span class="marks"><span class="outcome" :class="mark?.state" :title="mark?.title"><template v-if="mark"><StateGlyph :state="mark.state" :title="mark.title" :size="12" />{{ mark.label }}</template></span>
            <PendingWrites :count="pendingWrites" /></span>
        </div>
      </div>
    </footer>
  </section>
</template>

<style scoped>
.rig-panel { container-type: inline-size; display: flex; flex-direction: column; block-size: 100%; min-block-size: 0; overflow: hidden; font-size: 12px; color: var(--text); font-variant-numeric: tabular-nums; }
code, .row, .change, .counts, dl, .tally { font-family: var(--ui-mono); }
.clip { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-inline-size: 0; }

.bar { flex: 0 0 40px; box-sizing: border-box; display: flex; align-items: center; gap: 6px; padding-inline: 8px; border-block-end: 1px solid var(--border); }
.run { inline-size: 96px; justify-content: start; }
.run.active { border-color: var(--text); }
.run.armed, .keep.armed { border-color: var(--warn); color: var(--warn); }
.places { flex: none; display: flex; align-items: center; gap: 3px; color: var(--text-muted); margin-inline-end: -3px; }
.placements { flex: none; inline-size: 48px; }
.bar > .now { flex: 1; min-inline-size: 0; display: flex; align-items: center; gap: 7px; margin-inline-start: 6px; white-space: nowrap; }
.doing { min-inline-size: min-content; font-size: 15px; font-weight: 600; line-height: 1.15; white-space: normal; }
.now.fault > .doing, .now.fault > .code { color: var(--danger-text); }
.now.warning > .doing, .now.warning > .code { color: var(--warn); }
.code { min-inline-size: min-content; line-height: 1.15; white-space: normal; color: var(--text-dim); }
.progress { flex: none; display: flex; align-items: center; gap: 8px; }
.steps { display: flex; gap: 2px; inline-size: 150px; }
.steps i { flex: 1; block-size: 8px; background: var(--ui-surface); overflow: hidden; }
.steps b { display: block; block-size: 100%; background: var(--text-muted); }
.steps i.now { outline: 1px solid var(--text-muted); }
.steps .failed { outline: 1px solid var(--warn); background: repeating-linear-gradient(135deg, var(--warn) 0 2px, transparent 2px 5px); }
.steps .wait { outline: 1px dashed var(--decide); }
.steps i.now b { background: var(--accent-bright); }
.counts { display: flex; gap: 10px; }
.counts span { display: flex; align-items: center; justify-content: end; gap: 3px; inline-size: 7.5ch; }
.counts span:first-child { inline-size: 7ch; }
.counts svg { color: var(--text-dim); }

.facts { flex: 0 0 22px; min-block-size: 0; box-sizing: border-box; display: flex; align-items: center; gap: 14px; padding-inline: 8px; white-space: nowrap; color: var(--text-muted); border-block-end: 1px solid var(--border); }
.fact { flex: none; display: flex; align-items: center; gap: 5px; }
.platform { inline-size: 184px; overflow: hidden; }
.platform code { flex: none; }
.platform .warning { color: var(--warn); }
.scale { inline-size: 104px; }
.fit { inline-size: 90px; }
.check { inline-size: 190px; }
.fact.warning { color: var(--warn); }
.fault { color: var(--danger-text); }
.chips { flex: 1 1 auto; min-inline-size: 0; display: flex; gap: 6px; }
.shown { flex: 0 1 auto; min-inline-size: 0; block-size: 17px; display: flex; flex-wrap: wrap; gap: 4px 10px; overflow: hidden; }
.chip { flex: none; block-size: 17px; display: inline-flex; align-items: center; gap: 3px; }
.more { flex: none; inline-size: 3ch; line-height: 17px; color: var(--warn); }
.chip b { flex: none; font-weight: inherit; }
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
dl div { display: flex; gap: 6px; block-size: 13.5px; line-height: 13.5px; }
dt { inline-size: 5ch; color: var(--text-dim); }
.name dt { color: var(--role); font-weight: 700; }
dd { white-space: nowrap; display: flex; align-items: center; gap: 3px; font-size: 11px; }
small { color: var(--text-dim); font-size: inherit; }
.tally { align-self: end; display: flex; align-items: center; gap: 4px; color: var(--text-muted); }
.table { padding: 2px 8px 3px; border-block-start: 1px solid var(--border); }
.row { display: grid; grid-template-columns: 10px 8ch minmax(16px, 1fr) 8ch 7ch 6ch 11px; align-items: center; gap: 5px; block-size: 14px; font-size: 11px; line-height: 14px; white-space: nowrap; }
.label { color: var(--text-muted); overflow: hidden; }
.value, .sigma { text-align: end; }
.sigma, .unit { color: var(--text-dim); }
.row.weak .value, .row.inconsistent .value, .row.unobservable .value, .row.none .value { color: var(--text-dim); }
.mark { display: grid; color: var(--warn); }
.row.held .label { color: var(--warn); }
.quality.hollow { visibility: hidden; }
.unmarked { visibility: hidden; }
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
.change.aim { grid-template-columns: 10ch minmax(0, 1fr) 1ch minmax(0, 1fr) 11px; }
.change.writes .to { color: var(--text); }
.change.warning .to { color: var(--warn); }
.change.held .to { text-decoration: line-through; text-decoration-color: var(--text-faint); }
.press { flex: none; inline-size: 92px; display: flex; flex-direction: column; align-items: stretch; gap: 6px; }
.keep { justify-content: start; }
.marks { display: flex; align-items: center; justify-content: space-between; block-size: 16px; }
.outcome { display: flex; align-items: center; gap: 4px; block-size: 16px; white-space: nowrap; }
.outcome.warning { color: var(--warn); }

@container (max-width: 1000px) {
  .run { inline-size: 86px; padding-inline: 6px; }
  .steps { inline-size: 48px; }
  .progress { gap: 6px; }
  .counts { gap: 4px; font-size: 11px; }
  .places svg { inline-size: 12px; }
  .placements { inline-size: 40px; }
  .press { inline-size: 84px; }
  .outcome { gap: 2px; font-size: 11px; }
  .fit { inline-size: 83px; }
  .check { inline-size: 176px; }
  .doing { font-size: 13px; }
  .facts { flex-basis: 38px; flex-wrap: wrap; gap: 0 10px; align-content: center; font-size: 11px; line-height: 17px; }
  .chips { order: 1; flex: 1 0 100%; }
  .shown, .chip { block-size: 15px; }
  .more { line-height: 15px; }
  .platform { inline-size: 168px; }
  .scale { inline-size: 98px; }
  footer { flex-basis: 112px; grid-template-columns: 408px minmax(0, 1fr); }
  footer > * { padding-block: 3px; }
  .changes { grid-template-rows: repeat(8, 13px); }
  .change { line-height: 13px; }
  .save { gap: 5px; padding-inline: 6px; }
  .evidence { flex: 1 1 60px; }
  .row { grid-template-columns: 10px 8ch minmax(12px, 1fr) 7ch 7ch 6ch 11px; gap: 3px; font-size: 10px; }
  .change { font-size: 10px; grid-template-columns: 7ch minmax(0, 1fr) 1ch minmax(0, 1fr) 10px; gap: 1px; }
  .change.aim { grid-template-columns: 10ch minmax(0, 1fr) 1ch minmax(0, 1fr) 10px; }
  .changes { column-gap: 8px; }
}
</style>
