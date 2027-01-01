<!--
  The calibration run on one screen: what the operator does next, what each camera sees, how well each quantity is
  known, and what Apply would save. Shows only what it is given.
  spec: docs/spec/application/calibrate-rig.md#the-window
-->
<script setup lang="ts">
import UiPageBar from "@src/ui/UiPageBar.vue";
import UiCameraMark from "@src/ui/UiCameraMark.vue";
import { computed, onBeforeUnmount, reactive, ref, watch } from "vue";
import { useArmed } from "@src/connector/arm";
import { ROLE, THEME } from "@lib/camera-config";
import type { StatusView } from "@lib/motion-status";
import type { ConnectorState } from "@lib/connector/types";
import type { CanvasStatus, TeleCanvasStatus, TeleCanvasTarget } from "@lib/telecanvas";
import type { Size } from "@lib/telecanvas-peer";
import type { FrameFeed } from "@lib/orchestrator/client";
import CopyButton from "@src/connector/CopyButton.vue";
import CanvasReadout from "@src/components/telecanvas/CanvasReadout.vue";
import MotionStatusTag from "@src/components/MotionStatusTag.vue";
import PendingWrites from "@src/components/PendingWrites.vue";
import { displayRow } from "@src/components/telecanvas/canvas-readout";
import StateGlyph from "@src/components/StateGlyph.vue";
import StreamView from "@src/components/StreamView.vue";
import ConfirmPopover from "@src/ui/ConfirmPopover.vue";
import UiButton from "@src/ui/UiButton.vue";
import UiIcon from "@src/ui/UiIcon.vue";
import UiNumberField from "@src/ui/UiNumberField.vue";
import { STATUS_TONE } from "@src/ui/status";
import "@src/ui/native-controls.css";
import CoverageMap from "./CoverageMap.vue";
import { MAX_PLACEMENTS, type RigApply, type RigFault, type RigPlatform, type RigRun, type RigSaved, type RigSeen } from "./contract";
import { changeRows, checkOf, chips, countOf, displayFault, doing, dotPath, fitOf, inWords, midway, PINNED_AT, pinnedOf, platformOf, quantityRows, reasonOf, saidBy, savedOf, saveMark, saveOf, scaleOf, startBlock, startNext, steps, undoOf } from "./view";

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
const faults = computed(() => chips(run.value).filter(({ code }) => inWords(code) !== platform.value.code.toLowerCase()));
const reason = computed(() => reasonOf(now.value, chips(run.value)));
const parts = computed(() => steps(run.value));
const defaultPlacements = computed(() => (props.telemetry.platform.state === "absent" ? "6" : "3"));

const fact = (v: number | null | undefined, digits: number, unit: string) => (v == null ? "—" : v.toFixed(digits)) + ` ${unit}`;
const facts = computed(() => [{ name: "fit", ...fitOf(run.value) }, { name: "check", ...checkOf(run.value) }, { name: "saved", ...savedOf(props.telemetry.saved) }]);

const ROLES = ["L", "C", "R"] as const;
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
const mark = computed(() => { const found = saveMark(props.telemetry); return found && !saidBy(now.value, found) ? found : null; });
/** In a low window the details fold away under these. */
const open = ref(false);
const shown = computed(() => displayRow({ ...props.display }));
const brief = computed(() => changes.value.filter(({ name }) => name === "baseline" || name.endsWith(".pointing")));
/** The display can be seen and the mirrors can move. */
const clear = computed(() => run.value.phase === "waiting" && props.telemetry.motion_status?.kind !== "halted" && !displayFault(props.display.canvas));
const owed = computed(() => save.value.action === "resend" || props.telemetry.saved?.controller === "pending");

/** Start over an unsaved result takes a second press. */
const { armed, press } = useArmed();
const blocked = computed(() => startBlock(props.telemetry.blocked, props.display.canvas));
const unsaved = computed(() => { const { apply } = props.telemetry; return !!apply && !apply.fault && !apply.saved; });
const startTitle = computed(() => running.value ? run.value.phase === "solving" ? "End the solve" : "End the capture and solve what it has"
  : blocked.value ? blocked.value.message : armed.value === "start" ? "The result is not saved: press again to discard it" : "Capture, then solve the whole rig");
function startOrStop() {
  if (running.value) emit("stop");
  else if (press("start", unsaved.value)) emit("start");
}
function applyOrResend() {
  if (save.value.action === "resend") emit("resend");
  else emit("apply");
}

/** The chips that found no room in their line; none is ever cut. */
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
  const { width, height } = cells[role] ?? { width: 0, height: 0 }, w = Math.min(width, height * 4 / 3);
  return { inlineSize: `${w}px`, blockSize: `${w * 3 / 4}px` };
}
</script>

<template>
  <section class="rig-panel ui-controls native-controls" aria-label="Rig calibration">
    <UiPageBar class="bar">
      <!-- One button for both, so that the keyboard focus stays on it. -->
      <UiButton class="run" :class="{ armed: !running && armed === 'start' }" :icon="running ? 'stop' : 'play'" :variant="running ? 'running' : !blocked && startNext(now, telemetry.apply, owed) ? 'primary' : 'default'"
        :disabled="!running && !!blocked" :pending="pending === 'start' && !running || pending === 'stop'"
        :title="startTitle" @click="startOrStop">{{ running ? "Stop" : armed === "start" ? "Discard?" : "Start" }}</UiButton>
      <UiButton class="run" icon="check" :variant="clear ? 'primary' : 'default'" :disabled="!clear" :pending="pending === 'next'"
        :title="run.phase !== 'waiting' ? 'No run waits' : !clear || midway(run.next) ? now.title : 'The display stands still in its new place'" @click="emit('next')">{{ run.phase === "waiting" && run.repeat ? "Repeat" : "Continue" }}</UiButton>
      <span class="places" title="Places the display is put at"><UiIcon name="monitor" />×</span>
      <UiNumberField v-model="placements" class="placements" label="Placements" title="Places the display is put at" :min="1" :max="MAX_PLACEMENTS" :step="1" :digits="0"
        :empty-value="0" :placeholder="defaultPlacements" :disabled="running" />
      <span class="now" :class="now.state" :title="now.title" role="status">
        <StateGlyph v-if="now.label" :state="now.state" :title="now.title" :size="16" />
        <span class="doing">{{ now.label }}</span>
        <span class="reason">{{ reason }}</span>
      </span>
      <span class="progress">
        <span class="steps" aria-hidden="true"><i v-for="(part, i) in parts" :key="i" :class="part.state"><b :style="{ inlineSize: part.fill * 100 + '%' }"></b></i></span>
        <span class="counts"><span title="Placement of the display"><UiIcon name="monitor" :size="12" />{{ countOf(run.placement) }}</span><span title="Pose of this placement"><UiIcon name="camera" :size="12" />{{ countOf(run.pose) }}</span><span title="Mirror visit of this pose"><UiIcon name="crosshair" :size="12" />{{ countOf(run.visit) }}</span></span>
      </span>
    </UiPageBar>

    <div class="facts">
      <span class="fact platform" :title="platform.title"><StateGlyph :state="platform.state" :title="platform.title" :size="12" /><span class="clip">{{ platform.label }}</span><span v-if="platform.code" class="note" :class="platform.state">{{ inWords(platform.code) }}</span></span>
      <span class="fact scale" :title="scale.title"><StateGlyph :state="scale.state" :title="scale.title" :size="12" />mm: {{ scale.label }}</span>
      <span v-for="f in facts" :key="f.name" class="fact" :class="[f.name, f.state]" :title="f.title"><StateGlyph :state="f.state" :title="f.title" :size="12" />{{ f.name }} {{ f.text }}</span>
      <span class="chips" :title="faults.map(f => `${inWords(f.code)}: ${f.title}`).join('\n') || undefined">
        <span ref="chipRow" class="shown"><span v-for="chip in faults" :key="chip.code + chip.count" class="chip" :style="{ color: STATUS_TONE[chip.state] }" :title="chip.title"><StateGlyph :state="chip.state" :title="chip.title" :size="12" />{{ inWords(chip.code) }}<b v-if="chip.count !== null">×{{ chip.count }}</b></span></span>
        <span class="more" :title="faults.slice(-hidden || faults.length).map(f => `${inWords(f.code)}: ${f.title}`).join('\n')">{{ hidden ? `+${hidden}` : "" }}</span>
      </span>
      <span class="evidence" :class="{ none: !run.evidence }" :title="run.evidence ? `${run.evidence.path}\n${(run.evidence.bytes / 1e6).toFixed(1)} MB` : 'Where the detections are written'">
        <bdi>{{ run.evidence?.path ?? "—" }}</bdi></span>
      <CopyButton :text="run.evidence?.path ?? ''" title="Copy the evidence path" :disabled="!run.evidence" />
    </div>

    <div class="cameras">
      <article v-for="c in columns" :key="c.role" :style="{ '--role': THEME[c.role] }">
        <div :ref="observe" class="stage" :data-role="c.role">
          <div class="picture" :style="fit(c.role)">
            <!-- `flush`: no room for a title above, which would push the picture out below. -->
            <StreamView flush class="stream" :name="ROLE[c.role]" :feed="streams[c.role]" :theme="THEME[c.role]">
              <path v-if="c.path" class="dots halo" :d="c.path" /><path v-if="c.path" class="dots" :d="c.path" />
            </StreamView>
            <template v-if="c.counts?.some(Boolean)"><CoverageMap v-if="c.role === 'C'" class="map" :counts="c.counts" :cols="16" :rows="12" :enough="40" :color="THEME.C" title="Dots over the wide sensor" />
            <CoverageMap v-else class="map" :counts="c.counts" :cols="8" :rows="8" :enough="4" :color="THEME[c.role]" title="Visits over the mirror's ±155 V" /></template>
          </div>
        </div>
        <div class="strip">
          <UiCameraMark :role="c.role" />
          <MotionStatusTag v-if="c.role !== 'C' && telemetry.motion_status?.kind === 'halted'" :status="telemetry.motion_status" />
          <span :title="`${ROLE[c.role]}: dots in the last picture${c.of ? ', of the whole target' : ''}`"><StateGlyph v-if="c.few" state="warning" title="Too few dots" :size="12" />{{ c.dots ?? "—" }}<small v-if="c.role === 'C'">/{{ c.of ?? "—" }}</small><span class="word">&nbsp;dots</span></span>
          <span title="Exposure">{{ c.exposure }}</span>
          <span title="Bloom: how far the dots move at half the exposure"><span class="name">bloom&nbsp;</span>{{ c.bloom }}</span>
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
            <StateGlyph :class="{ unmarked: row.carried }" :state="row.state" :title="row.title" :size="11" />
          </div>
        </div>
      </article>
    </div>

    <footer :class="{ open }">
      <UiButton class="fold" variant="quiet" :icon="open ? 'chevron-down' : 'chevron-up'" :title="open ? 'Hide the display and the changes' : 'Show the display and every change'"
        :aria-label="open ? 'Hide the display and the changes' : 'Show the display and every change'" :aria-expanded="open" @click="open = !open" />
      <div class="brief">
        <span :title="shown.title">Display <StateGlyph :state="shown.state" :title="shown.title" :size="12" /></span>
        <span v-for="row in brief" :key="row.name" class="change" :class="[row.use, row.state]" :title="row.title"><span class="label">{{ row.label }}</span> {{ row.from }} → <span class="to">{{ row.to }}</span> {{ row.unit }}</span>
      </div>
      <div class="details">
        <CanvasReadout v-bind="display" compact :locked="running" @panel="emit('panel', $event)" @show-target="emit('showTarget')" @clear-target="emit('clearTarget')" />
        <div class="changes">
          <div v-for="row in changes" :key="row.name" class="change" :class="[row.use, row.state]" :title="row.title">
            <span class="label">{{ row.label }}</span>
            <span class="value from">{{ row.from }}</span>
            <span class="arrow">{{ row.use === "writes" || row.use === "derived" ? "→" : row.use === "same" ? "=" : "" }}</span>
            <span class="value to">{{ row.to }}</span>
            <span class="unit">{{ row.unit }}</span>
            <StateGlyph :class="{ unmarked: row.state === 'idle' && (row.use === 'derived' || row.use === 'same') }" :state="row.state" :title="row.title" :size="11" />
          </div>
        </div>
      </div>
      <div class="press">
          <UiButton class="keep" :icon="save.action === 'resend' ? 'refresh' : 'check'" :variant="save.primary ? 'primary' : 'default'" :disabled="!!save.block"
            :pending="pending === 'apply' || pending === 'resend'" :title="save.block ?? save.title" @click="applyOrResend">{{ save.label }}</UiButton>
          <ConfirmPopover icon="reset" :action="undo.label" labelled danger :title="undo.title" :disabled="!!undo.block || pending === 'revert'" :disabled-reason="undo.block ?? undefined"
            @confirm="emit('revert')" />
          <span class="marks"><span class="outcome" :class="mark?.state" :title="mark?.title"><template v-if="mark"><StateGlyph :state="mark.state" :title="mark.title" :size="12" />{{ mark.label }}</template></span>
            <PendingWrites :count="pendingWrites" /></span>
      </div>
    </footer>
  </section>
</template>

<style scoped>
.rig-panel { container-type: inline-size; display: flex; flex-direction: column; block-size: 100%; min-block-size: 0; overflow: hidden; font-size: var(--fs-body); color: var(--text); font-variant-numeric: tabular-nums; }
.row, .change, .counts, .strip { font-family: var(--font-mono); }
.clip { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-inline-size: 0; }

.run { inline-size: var(--w-select); justify-content: start; }
.run.armed { border-color: var(--warn); color: var(--warn); }
.places { flex: none; display: flex; align-items: center; gap: var(--sp-4); color: var(--text-muted); margin-inline-end: calc(-1 * var(--sp-4)); }
.placements { flex: none; inline-size: var(--w-short); }
.bar > .now { flex: 1; min-inline-size: 0; display: flex; align-items: center; gap: var(--sp-6); margin-inline-start: var(--sp-6); white-space: nowrap; }
.doing { min-inline-size: min-content; font-size: var(--fs-title); font-weight: var(--fw-strong); line-height: 1.15; white-space: normal; }
.now.fault > .doing, .now.fault > .reason { min-inline-size: min-content; line-height: 1.15; white-space: normal; color: var(--text-strong); }
.now.warning > .doing, .now.warning > .reason { color: var(--warn); }
.code { min-inline-size: min-content; line-height: 1.15; white-space: normal; color: var(--text-strong); }
.progress { flex: none; display: flex; align-items: center; gap: var(--sp-8); }
.steps { display: flex; gap: var(--sp-2); inline-size: var(--w-slider-min); }
.steps i { flex: 1; block-size: 8px; background: var(--ui-surface); overflow: hidden; }
.steps b { display: block; block-size: 100%; background: var(--text-muted); }
.steps i.now { outline: 1px solid var(--text-muted); }
.steps .failed { outline: 1px solid var(--warn); background: repeating-linear-gradient(135deg, var(--warn) 0 2px, transparent 2px 5px); }
.steps .wait { outline: 1px dashed var(--decide); }
.steps i.now b { background: var(--accent-bright); }
.counts { display: flex; gap: var(--sp-8); }
.counts span { display: flex; align-items: center; justify-content: end; gap: var(--sp-4); inline-size: 7.5ch; }
.counts span:first-child { inline-size: 7ch; }
.counts svg { color: var(--text-muted); }

.facts { flex: 0 0 var(--h-caption); min-block-size: 0; box-sizing: border-box; display: flex; align-items: center; gap: var(--sp-12); padding-inline: var(--sp-8); white-space: nowrap; color: var(--text-muted); font-size: var(--fs-label); border-block-end: 1px solid var(--border); }
.fact { flex: none; display: flex; align-items: center; gap: var(--sp-4); }
.platform { inline-size: 27ch; overflow: hidden; }
.platform .note { flex: none; }
.platform .warning { color: var(--warn); }
.scale { inline-size: var(--w-choice); }
.fit { inline-size: var(--w-select); }
.check { inline-size: 28ch; }
.fact.saved { inline-size: 28ch; }
.fact.warning { color: var(--warn); }
.fault { color: var(--danger-text); }
.chips { flex: 1 1 auto; min-inline-size: 0; display: flex; gap: var(--sp-6); }
.shown { flex: 0 1 auto; min-inline-size: 0; block-size: var(--h-row); display: flex; flex-wrap: wrap; gap: var(--sp-4) var(--sp-8); overflow: hidden; }
.chip { flex: none; block-size: var(--h-row); display: inline-flex; align-items: center; gap: var(--sp-4); }
.more { flex: none; inline-size: 3ch; line-height: var(--h-row); color: var(--warn); }
.chip b { flex: none; font-weight: inherit; }
.evidence { flex: 0 1000 28ch; min-inline-size: var(--w-number); overflow: hidden; text-overflow: ellipsis; direction: rtl; text-align: end; }
.evidence.none { color: var(--text-faint); }

.cameras { flex: 0 1 auto; display: grid; grid-template: minmax(0, 1fr) / repeat(3, minmax(0, 1fr)); gap: var(--sp-8); padding: var(--sp-8) var(--sp-8) var(--sp-2); min-block-size: 0; }
/* What is left of the height stands under the three. */
article { display: grid; grid-template: minmax(0, auto) auto auto / minmax(0, 1fr); align-content: start; min-block-size: 0; min-inline-size: 0; }
/* Its picture is as large as it was measured: it must not hold it open. */
.stage { contain: size; aspect-ratio: 4 / 3; place-self: stretch; min-block-size: 0; min-inline-size: 0; display: grid; place-items: start center; }
.dots { fill: none; stroke: var(--role); stroke-width: 3px; stroke-linecap: round; vector-effect: non-scaling-stroke; }
.dots.halo { stroke: #000; stroke-width: 5px; opacity: .6; }
.picture { position: relative; }
.picture > .stream { inline-size: 100%; block-size: 100%; }
.map { position: absolute; inset-block-end: var(--sp-4); inset-inline-end: var(--sp-4); block-size: 20%; }
.strip { display: flex; align-items: center; gap: var(--sp-12); block-size: var(--h-table-row); margin-block: var(--sp-4) var(--sp-2); font-size: var(--fs-label); line-height: var(--h-table-row); white-space: nowrap; overflow: hidden; }
.strip > * { flex: none; display: flex; align-items: center; }
small { color: var(--text-muted); font-size: inherit; }
.tally { margin-inline-start: auto; gap: var(--sp-4); color: var(--text-muted); }
.table { padding-block-start: var(--sp-2); border-block-start: 1px solid var(--border); }
.row { display: grid; grid-template-columns: 10px 8ch minmax(16px, 1fr) 8ch 7ch 6ch 11px; align-items: center; gap: var(--sp-4); block-size: var(--h-table-row); font-size: var(--fs-label); line-height: var(--h-table-row); white-space: nowrap; }
.label { color: var(--text-muted); overflow: hidden; }
.value, .sigma { text-align: end; }
.sigma, .unit { color: var(--text-muted); }
.row.weak .value, .row.inconsistent .value, .row.unobservable .value, .row.none .value { color: var(--text-muted); }
.mark { display: grid; color: var(--warn); }
.row.held .label { color: var(--warn); }
.quality.hollow { visibility: hidden; }
.unmarked { visibility: hidden; }
.quality { position: relative; block-size: 6px; background: var(--ui-surface); }
.quality::after { content: ""; position: absolute; inset-block: calc(-1 * var(--sp-2)); inset-inline-start: var(--at); inline-size: 1px; background: var(--text-muted); }
.quality b { display: block; block-size: 100%; background: var(--text-faint); }
.quality .ok { background: var(--ok); }
.quality .warning { background: var(--warn); }
@media (min-height: 900px) { .row { block-size: var(--h-row); line-height: var(--h-row); } }

footer { position: relative; flex: none; display: flex; border-block-start: 1px solid var(--border); }
.fold, .brief { display: none; }
/* Packed from the left: what Apply writes stands beside it. */
.details { flex: 0 1 auto; min-inline-size: 0; display: grid; grid-template-columns: minmax(0, 64ch) minmax(0, 72ch); }
.details > * { align-content: start; padding: var(--sp-4) var(--sp-8); min-inline-size: 0; }
.changes { display: grid; grid-template: repeat(8, var(--h-table-row)) / repeat(2, minmax(0, 32ch)); grid-auto-flow: column; column-gap: var(--sp-12); border-inline-start: 1px solid var(--border); }
.change { font-size: var(--fs-label); line-height: var(--h-table-row); white-space: nowrap; color: var(--text-muted); }
.changes > .change { display: grid; grid-template-columns: 7ch minmax(0, 1fr) 1ch 7ch 4ch 11px; gap: var(--sp-6); align-items: center; }
.change.writes .to { color: var(--text); }
.change.warning .to { color: var(--warn); }
.change.held .to { text-decoration: line-through; text-decoration-color: var(--text-faint); }
.press { flex: none; inline-size: var(--w-select); display: flex; flex-direction: column; align-items: stretch; gap: var(--sp-2); padding: var(--sp-4) var(--sp-8) var(--sp-4) 0; }
.press:not(:has(.confirm-trigger:hover, .confirm-trigger:focus-visible)) { --ui-danger: var(--text); }
.keep { justify-content: start; }
.marks { display: flex; align-items: center; justify-content: space-between; block-size: var(--h-row); }
.outcome { display: flex; align-items: center; gap: var(--sp-4); block-size: var(--h-row); white-space: nowrap; }
.outcome.warning { color: var(--warn); }

@container (max-width: 1000px) {
  .steps { inline-size: var(--w-short); }
  .progress { gap: var(--sp-6); }
  .counts { gap: var(--sp-4); font-size: var(--fs-label); }
  .places svg { inline-size: 12px; }
  .outcome { gap: var(--sp-2); font-size: var(--fs-label); }
  .facts { flex-basis: calc(2 * var(--h-row)); flex-wrap: wrap; gap: 0 var(--sp-8); align-content: center; font-size: var(--fs-label); line-height: var(--h-row); }
  /* What the run found in the first line; what it left out and where it wrote, in the second. */
  .facts::after { content: ""; order: 1; flex: 0 0 100%; }
  .chips, .evidence, .facts > :last-child { order: 2; }
  .chips { flex: 1 1 0; }
  .facts > :last-child { margin-block: calc(-1 * var(--sp-2)); }
  .platform { inline-size: 26ch; }
  .details { flex: 1; grid-template-columns: minmax(0, 4fr) minmax(0, 5fr); }
  .evidence { flex: 0 1 28ch; }
  .row { grid-template-columns: 10px 8ch minmax(12px, 1fr) 7ch 7ch 6ch 11px; }
  .strip { gap: var(--sp-6); }
  .word { display: none; }
  .changes { column-gap: var(--sp-8); }
  .changes > .change { grid-template-columns: 7ch minmax(0, 1fr) 1ch 7ch 11px; gap: var(--sp-4); }
  .changes .unit { display: none; }
}
@container (max-width: 860px) {
  /* The units tell the exposure from the bloom, so that `halted` leaves the count whole. */
  .strip { gap: var(--sp-4); }
  .name { display: none; }
  .brief { gap: var(--sp-8); }
}
/* A low window keeps its height for the pictures: the details fold into one line and open over the tables. */
@media (max-height: 700px) {
  article { grid-template-rows: auto auto minmax(0, 1fr); }
  .table { overflow-y: auto; scrollbar-width: thin; }
  .row.carried { display: none; }
  footer { align-items: center; gap: var(--sp-8); padding: var(--sp-4) var(--sp-8); }
  .fold { display: inline-flex; flex: none; }
  .brief { flex: 1; min-inline-size: 0; display: flex; align-items: center; gap: var(--sp-12); overflow: hidden; white-space: nowrap; font-size: var(--fs-label); }
  .brief > * { flex: none; }
  .details { display: none; }
  .open > .details { position: absolute; inset: auto 0 100%; display: grid; background: var(--bg-app); border-block-start: 1px solid var(--border); }
  .press { inline-size: auto; flex-direction: row; align-items: center; padding: 0; }
  .keep { inline-size: var(--w-label); }
}
</style>
