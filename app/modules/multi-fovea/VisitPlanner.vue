<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { onMounted, watchEffect, computed, onUnmounted, ref, shallowRef, toRaw, watch } from "vue";
import "@src/ui/native-controls.css";
import UiButton from "@src/ui/UiButton.vue";
import UiNumberField from "@src/ui/UiNumberField.vue";
import UiToggle from "@src/ui/UiToggle.vue";
import { MAX_EXPOSURE_OFFSET_US } from "./contract";
import { visitOffset } from "./planner/scan";
import type { PlannedVisit, VisitTurn } from "./planner/loop";
import { throughExposure } from "./planner/paths";
import { predictedVisitAngle } from "./planner/prediction";
import { replayJsonl, simulateReplay } from "./planner/replay";
import { demoRig, runSimulation, SimulationClock } from "./planner/simulation";
import { TargetRoster, type TargetDefinition } from "./planner/targets";
import { compileStaticTour } from "./planner/tour";
import VisitInspector from "./VisitInspector.vue";
import VisitTimeline from "./VisitTimeline.vue";

import { benchAngle as angle, benchObservation, benchTargets, seedAt } from "./simulator/bench";
import { loadBench } from "./simulator/render";

const exposureOffsetUs = ref(0);
const rig = { ...demoRig(), observe: benchObservation, get triggerDelayUs() { return exposureOffsetUs.value; } };
const targets = ref(benchTargets());
const selected = ref("C");
const index = computed(() => targets.value.findIndex(t => t.id === selected.value));
const current = computed(() => targets.value[index.value]);
const preview = shallowRef<VisitTurn[]>([]);
const history = shallowRef<VisitTurn[]>([]);
const historyLimit = 128;
const truncated = computed(() => history.value[0]?.visit > 1);
let runId: string | undefined;
let counterStart = { L: 0, R: 0 };
const turns = computed(() => history.value.length ? history.value : preview.value);
const active = computed(() => history.value.at(-1));
const activeId = computed(() => active.value?.kind === "planned" ? active.value.target.id : undefined);
const pass = computed(() => active.value?.pass ?? 2);
const error = ref("");
const fit = ref("");
const moving = computed(() => targets.value.some(t => t.enabled && t.location.kind === "track"));
const shown = computed(() => turns.value.filter(t => t.pass === pass.value));
const visits = computed(() => {
  const planned = shown.value.filter(t => t.kind === "planned");
  return planned.map((visit, i) =>
    planned[i + 1]?.schedule.directHandoff === false ? visit : throughExposure(visit));
});
const skipped = computed(() => shown.value.filter(t => t.kind === "skipped"));
const startOf = (s: PlannedVisit["schedule"]) =>
  s.directHandoff ? s.startUs : s.startUs - s.phaseWaitUs - s.cameraWaitUs - s.preparationWaitUs + (s.transferStretchUs ?? 0);
const origin = computed(() => visits.value.length ? startOf(visits.value[0].schedule) : 0);
const duration = computed(() => (visits.value.at(-1)?.schedule.endUs ?? origin.value) - origin.value);
const selectedPlan = computed(() => visits.value.find(t => t.target.id === selected.value));
const rate = computed(() => {
  if (!active.value) return duration.value ? (1e6 / duration.value).toFixed(2) + " Hz per target" : "—";
  const recent = history.value.filter(t => t.kind === "planned").filter(t => t.target.id === activeId.value);
  if (recent.length < 2) return "—";
  const previous = recent.at(-2)!.schedule.waveformUs;
  return (1e6 / (recent.at(-1)!.schedule.waveformUs - previous)).toFixed(2) + " Hz";
});
const colors = ["#54dcca", "#ffbf59", "#b8a2ff", "#ff91b9", "#89cbff", "#a7dc6f"];
const color = (id: string) => colors[(id.charCodeAt(0) - 65) % colors.length];

let clock: SimulationClock | undefined;
const running = ref(false);
const time = ref(0);
let animation = 0, lastTick = 0;
function pause() {
  cancelAnimationFrame(animation);
  running.value = false;
}
function stop() {
  pause();
  history.value = [];
  clock = undefined;
  runId = undefined;
  time.value = 0;
  counterStart = { L: 0, R: 0 };
}
onUnmounted(pause);

function step(inspect = false) {
  if (error.value) return;
  if (!clock) {
    clock = new SimulationClock(rig, toRaw(targets.value));
    runId = undefined;
  }
  const next = clock.next();
  if (!next) {
    pause();
    if (active.value?.kind === "planned") time.value = active.value.schedule.endUs;
    return;
  }
  const expired = history.value.length === historyLimit ? history.value[0] : undefined;
  if (expired?.kind === "planned") {
    for (const marker of expired.schedule.markers) {
      for (const eye of marker.cameras) counterStart[eye]++;
    }
  }
  history.value = [...history.value.slice(1 - historyLimit), next];
  if (next.kind === "skipped") time.value = 0;
  else if (!inspect) time.value = startOf(next.schedule);
  else {
    const first = next.schedule.markers[0];
    time.value = next.schedule.startUs + first.tOffsetUs + first.pulseUs / 2;
  }
}
function tick(now: number) {
  // 1/40 speed. A skipped turn gets a short display hold without advancing the simulated clock.
  time.value += 25 * (now - lastTick);
  lastTick = now;
  const turn = active.value;
  if (!turn || time.value >= (turn.kind === "planned" ? turn.schedule.startUs + turn.motion.handoff.tOffsetUs : 6000)) step();
  if (running.value) animation = requestAnimationFrame(tick);
}
function play() {
  if (!active.value) step();
  if (!active.value) return;
  running.value = true;
  lastTick = performance.now();
  animation = requestAnimationFrame(tick);
}

watch([targets, exposureOffsetUs], ([list]) => {
  error.value = "";
  fit.value = "";
  if (!clock) runId = undefined;
  const defs = toRaw(list);
  try {
    preview.value = runSimulation(rig, defs, 2);
    clock?.sync(defs);
  } catch (e) {
    if (running.value) pause();
    preview.value = [];
    error.value = e instanceof Error ? e.message : String(e);
    return;
  }
  if (moving.value || !preview.value.length) return;
  try {
    const roster = new TargetRoster();
    for (const d of defs) roster.add(d);
    const { spec, labels } = compileStaticTour(roster, rig);
    fit.value = [spec.periodUs / 1000 + " ms", labels.length + "/8 triggers",
      spec.samples.length + "/4096 samples"].join(" · ");
  } catch (e) {
    fit.value = e instanceof Error ? e.message : String(e);
  }
}, { deep: true, immediate: true });

function save() {
  runId ??= crypto.randomUUID?.() ?? crypto.getRandomValues(new Uint32Array(4)).join("-");
  const data = replayJsonl(simulateReplay(turns.value, { runId, counterStart, truncated: truncated.value }));
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([data], { type: "application/x-ndjson" }));
  a.download = "multi-tracking-simulation.jsonl";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

type Point = { x: number; y: number };
const project = (p: Point) => ({ x: 720 + 3199 * Math.tan(p.x), y: 540 + 3165 * Math.tan(p.y) });
const camera = ref<HTMLCanvasElement>();
const paint = shallowRef<Awaited<ReturnType<typeof loadBench>>>();
const sceneTime = computed(() => Math.floor(time.value * 30 / 1e6) / 30);
onMounted(async () => { paint.value = await loadBench(); });
watchEffect(() => {
  const ctx = camera.value?.getContext("2d");
  if (ctx) paint.value?.(ctx, { seconds: sceneTime.value });
});
function center({ location }: TargetDefinition) {
  if (location.kind === "fixed") return project(location.angle);
  return project(benchObservation(location, sceneTime.value));
}

function setMotion(target: TargetDefinition, mode: "fixed" | "track") {
  const loc = target.location;
  if (loc.kind === mode) return;
  const c = center(target);
  if (loc.kind === "track") {
    const a = angle(c);
    target.location = { kind: "fixed", angle: { x: a.x + loc.aimOffset.x, y: a.y + loc.aimOffset.y } };
  } else {
    const seed = seedAt(c, sceneTime.value);
    target.location = {
      kind: "track", roi: { x: seed.x - 32, y: seed.y - 32, width: 64, height: 64 },
      aimOffset: { x: 0, y: 0 }, maxAgeUs: 150000, maxSpeedRadS: 0.5,
    };
  }
}

const draftPass = computed(() => preview.value.filter(t => t.kind === "planned").filter(t => t.pass === 2));
const points = computed(() => targets.value.map(target => {
  const plan = draftPass.value.find(v => v.target.id === target.id);
  const seed = center(target);
  const initial = angle(seed);
  const { location, program } = target;
  const aim = location.kind === "fixed" ? location.angle :
    { x: initial.x + location.aimOffset.x, y: initial.y + location.aimOffset.y };
  const pos = project(aim);
  let path = "";
  if (program.kind !== "object") {
    const p = program.profile;
    const closed = p.scan_mode === "ellipse";
    const offsets = closed ? Array.from({ length: 64 }, (_, i) => visitOffset(p, i / 64)) : [visitOffset(p, 0), visitOffset(p, 1)];
    path = "M" + offsets.map(o => {
      const pt = project({ x: aim.x + o.x, y: aim.y + o.y });
      return pt.x + " " + pt.y;
    }).join("L") + (closed ? "Z" : "");
  }
  return { target, seed, pos, path, planned: !!plan };
}));
const route = computed(() => points.value.filter(p => p.planned).map(p => p.pos.x + "," + p.pos.y).join(" "));
const cursor = computed(() => {
  const t = active.value;
  if (t?.kind !== "planned") return;
  const s = t.schedule;
  const at = time.value - s.startUs;
  if (at < 0) return { state: "Waiting" };
  if (at < s.entryUs || time.value >= s.endUs - s.exitUs) return { state: "Travel" };
  const aim = predictedVisitAngle(t.target, t.estimate, time.value);
  if (!aim) return;
  const p = s.profile;
  const phase = (time.value - s.waveformUs + s.ringOffsetUs) / s.periodUs;
  const offset = p ? visitOffset(p, phase) : { x: 0, y: 0 };
  const exposed = s.markers.some(m => at >= m.tOffsetUs && at < m.tOffsetUs + m.pulseUs);
  return { state: exposed ? "Exposure" : "Scan", point: project({ x: aim.x + offset.x, y: aim.y + offset.y }) };
});

let serial = 3;
function reset() {
  stop();
  exposureOffsetUs.value = 0;
  targets.value = benchTargets();
  selected.value = "C";
  serial = 3;
}

function add() {
  const id = serial < 26 ? String.fromCharCode(65 + serial) : "T" + serial;
  const t = (serial - 3) * 2.4;
  const pos = { x: 720 + 140 * Math.sin(t), y: 540 - 120 * Math.cos(t) };
  targets.value.push({
    id, label: "Object " + id, enabled: true, eyes: "stereo", distanceMm: 5000,
    location: { kind: "fixed", angle: angle(pos) }, program: { kind: "object", exposureUs: 2000 },
  });
  selected.value = id;
  serial++;
}

function reorder(step: number) {
  const i = index.value;
  const [target] = targets.value.splice(i, 1);
  targets.value.splice(i + step, 0, target);
}

function remove() {
  const i = index.value;
  targets.value.splice(i, 1);
  selected.value = targets.value[Math.min(i, targets.value.length - 1)]?.id ?? "";
}

const scene = ref<SVGSVGElement>();
let drag: { pointer: number; dx: number; dy: number } | undefined;
function pointer(e: PointerEvent) {
  return new DOMPoint(e.clientX, e.clientY).matrixTransform(scene.value!.getScreenCTM()!.inverse());
}
function startDrag(e: PointerEvent, target: TargetDefinition) {
  if (e.button !== 0 || drag) return;
  selected.value = target.id;
  const at = pointer(e);
  const c = center(target);
  drag = { pointer: e.pointerId, dx: c.x - at.x, dy: c.y - at.y };
  scene.value!.setPointerCapture(e.pointerId);
}
function moveDrag(e: PointerEvent) {
  if (drag?.pointer !== e.pointerId || !current.value) return;
  const at = pointer(e);
  const x = Math.min(1350, Math.max(90, at.x + drag.dx));
  const y = Math.min(990, Math.max(90, at.y + drag.dy));
  const loc = current.value.location;
  if (loc.kind === "fixed") loc.angle = angle({ x, y });
  else {
    loc.roi.x = seedAt({ x, y }, sceneTime.value).x - loc.roi.width / 2;
    loc.roi.y = y - loc.roi.height / 2;
  }
}
</script>

<template>
  <div class="planner ui-controls native-controls">
    <header class="toolbar">
      <strong>Multi Tracking</strong>
      <span class="muted">Offline simulation · No camera control</span>
      <div class="exposure-offset">
        <span>Exposure offset</span>
        <UiNumberField v-model="exposureOffsetUs" label="Tour exposure offset" unit="µs"
          :min="-MAX_EXPOSURE_OFFSET_US" :max="MAX_EXPOSURE_OFFSET_US" :digits="0" :step="10" />
      </div>
      <span class="space"></span>
      <span class="muted">1/40×</span>
      <UiButton :icon="running ? 'pause' : 'play'" :pressed="running" :disabled="!!error || (!active && !preview.length)"
        @click="running ? pause() : play()">{{ running ? 'Pause' : 'Play' }}</UiButton>
      <UiButton icon="chevron-right" :disabled="running || !!error || (!active && !preview.length)"
        title="Next visit" @click="step(true)">Step</UiButton>
      <UiButton icon="stop" :disabled="!active" title="Stop playback" aria-label="Stop playback" @click="stop" />
      <UiButton icon="reset" variant="quiet" title="Restore example" aria-label="Restore example" @click="reset" />
      <UiButton icon="file-export" :disabled="!turns.length" @click="save"
        :title="active ? 'Save latest ' + history.length + ' visits' : 'Save two simulated passes'">
        Replay JSONL<span v-if="truncated"> · Last {{ historyLimit }}</span>
      </UiButton>
    </header>
    <div class="workspace">
      <section class="roster">
        <div class="bar">
          <strong>Targets</strong><span class="muted">{{ targets.length }}</span>
          <span class="space"></span>
          <UiButton icon="plus" title="Add target" aria-label="Add target" @click="add" />
        </div>
        <div class="list">
          <div v-for="t in targets" :key="t.id" class="entry" :class="{ active: t.id === selected }"
            :style="{ boxShadow: t.id === activeId ? 'inset 3px 0 ' + color(t.id) : '' }">
            <button class="pick" type="button" :aria-pressed="t.id === selected" @click="selected = t.id">
              <b :style="{ color: color(t.id) }">{{ t.id }}</b>
              <span class="name">{{ t.label || t.id }}
                <small>{{ t.eyes === 'stereo' ? 'L + R' : t.eyes }} · {{ t.location.kind === 'fixed' ? 'Fixed' : 'Track' }}</small>
              </span>
            </button>
            <UiToggle v-model="t.enabled" :label="'Enable ' + t.id" />
          </div>
        </div>
        <div class="bar actions">
          <UiButton icon="chevron-up" title="Move earlier" aria-label="Move earlier" :disabled="index <= 0" @click="reorder(-1)" />
          <UiButton icon="chevron-down" title="Move later" aria-label="Move later"
            :disabled="!current || index === targets.length - 1" @click="reorder(1)" />
          <span class="space"></span>
          <UiButton icon="minus" title="Remove selected target" aria-label="Remove selected target" :disabled="!current" @click="remove" />
        </div>
      </section>
      <section class="wide">
        <div class="bar">
          <strong>Wide</strong><span class="muted">{{ active ? 'Draft' : '30 Hz' }}</span><span class="space"></span>
          <span v-if="active" class="muted">
            Pass {{ pass }} · {{ activeId ?? 'Skipped' }}<template v-if="cursor"> · {{ cursor.state }} · {{ rate }}</template>
          </span>
          <span v-else class="muted">{{ visits.length }} {{ visits.length === 1 ? 'visit' : 'visits' }} · {{ rate }}</span>
        </div>
        <svg ref="scene" class="scene" viewBox="0 0 1440 1080" role="group" aria-label="Wide camera simulation"
          @pointermove="moveDrag" @lostpointercapture="drag = undefined">
          <foreignObject width="1440" height="1080" pointer-events="none">
            <canvas ref="camera" width="1440" height="1080" />
          </foreignObject>
          <polygon :points="route" fill="none" stroke="#aebdd279" stroke-width="2" stroke-dasharray="5 7" />
          <g v-for="{ target, seed, pos, path } in points" :key="target.id" class="target"
            :color="color(target.id)" :opacity="target.enabled ? 1 : 0.4" stroke="currentColor"
            fill="none" stroke-width="2.5" @pointerdown.prevent="startDrag($event, target)">
            <title>{{ target.label }} · {{ Math.round(seed.x) }}, {{ Math.round(seed.y) }}</title>
            <template v-if="target.location.kind === 'track'">
              <rect :x="seed.x - target.location.roi.width / 2" :y="seed.y - target.location.roi.height / 2"
                :width="target.location.roi.width" :height="target.location.roi.height" rx="6" stroke-dasharray="7 5" fill="currentColor" fill-opacity=".08" />
              <line :x1="seed.x" :y1="seed.y" :x2="pos.x" :y2="pos.y" stroke-dasharray="4 4" />
            </template>
            <path v-if="path" :d="path" />
            <circle :cx="pos.x" :cy="pos.y" r="23" stroke-width="2" fill="transparent"
              :stroke-opacity="target.id === selected ? 1 : 0.35" />
            <circle :cx="pos.x" :cy="pos.y" :r="target.id === selected ? 7 : 5" fill="currentColor" />
            <text :x="seed.x" :y="seed.y - 80" stroke="#13161b" paint-order="stroke" stroke-width="6" fill="currentColor" text-anchor="middle"
              font-weight="650" font-size="24">{{ target.id }}</text>
          </g>
          <g v-if="cursor?.point" :transform="'translate(' + cursor.point.x + ' ' + cursor.point.y + ')'"
            stroke="#fff" stroke-width="3" pointer-events="none">
            <circle r="13" :fill="cursor.state === 'Exposure' ? '#fff9' : 'none'" />
            <path d="M-34 0H-17 M17 0H34 M0 -34V-17 M0 17V34" />
          </g>
        </svg>
        <div v-if="error || skipped.length" class="error" role="alert">
          {{ error }}<div v-for="s in skipped" :key="s.visit">{{ s.targetId }} · Skipped · {{ s.reason }}</div>
        </div>
        <div class="bar summary">
          <span v-if="selectedPlan" :style="{ color: color(selected) }">{{ selected }}
            · {{ selectedPlan.motion.peakSlewVoltsPerMs.toFixed(1) }} V/ms
            · {{ selectedPlan.motion.samples.length }} samples</span>
          <span v-else-if="current" class="muted">{{ current.enabled ? 'No plan' : 'Disabled' }}</span>
          <span v-else class="muted">No targets</span>
        </div>
      </section>
      <aside>
        <template v-if="current">
          <div class="bar">
            <b :style="{ color: color(selected) }">{{ selected }}</b>
            <input v-model="current.label" aria-label="Target name" maxlength="64" placeholder="Name" />
          </div>
          <VisitInspector :key="current.id" v-model="targets[index]"
            :trigger-delay-us="exposureOffsetUs" @motion="setMotion(current, $event)" />
        </template>
      </aside>
      <div class="monitor">
        <VisitTimeline v-if="duration" :visits="visits" :origin="origin" :duration="duration" :pass="pass"
          :time="activeId ? time : undefined"
          :color="color" :selected="selected" @select="selected = $event" />
        <footer class="bar">
          <strong>Static tour</strong>
          <span class="muted">{{ moving ? 'Tracking active' : fit || '—' }}</span>
          <span class="space"></span>
          <UiButton v-if="moving" @click="targets.forEach(t => t.enabled && setMotion(t, 'fixed'))">Fix all</UiButton>
        </footer>
      </div>
    </div>
  </div>
</template>

<style scoped>
.planner {
  --bg-app: #1c1e21; --border: #373b40; --text: #e7eaed; --text-muted: #a5abb5;
  --accent: #3a8cdf; --accent-bright: #70c7ff; --danger-text: #ff9992;
  display: grid; height: 100%; grid-template: auto minmax(0, 1fr) / minmax(0, 1fr);
  container-type: inline-size; color-scheme: dark; color: var(--text); background: var(--bg-app);
  font: 12px/1.4 system-ui, sans-serif; font-variant-numeric: tabular-nums; text-align: left;
}
.planner * { box-sizing: border-box; }
.toolbar, .bar { display: flex; gap: 9px; align-items: center; min-height: 42px; }
.toolbar { padding: 0 14px; border-bottom: 1px solid var(--border); flex-wrap: wrap; }
.toolbar strong { font-size: 14px; }
.exposure-offset { display: grid; grid-template-columns: auto 104px; align-items: center; gap: 7px; }
.space { flex: 1; }
.muted, small { color: var(--text-muted); }
.workspace { display: grid; grid-template-columns: 205px minmax(0, 1fr) 332px;
  grid-template-rows: minmax(380px, 1fr) auto; }
.roster, .wide { min-height: 0; display: flex; flex-direction: column; padding: 0 12px; }
.roster { border-right: 1px solid var(--border); }
.list { overflow-y: auto; flex: 1; }
.entry, .pick { display: flex; align-items: center; min-width: 0; }
.entry { border-radius: 6px; padding-right: 8px; }
.entry:hover { background: #fff1; }
.entry.active { background: var(--ui-selected); }
.pick { gap: 10px; flex: 1; font: inherit; text-align: left; border: 0; padding: 9px; background: none; color: inherit; cursor: pointer; }
.pick b { font: 600 14px var(--ui-mono); }
.name { text-overflow: ellipsis; overflow: hidden; white-space: nowrap; }
small { display: block; font-size: 11px; }
.actions { border-top: 1px solid var(--border); }
.scene { min-height: 0; width: 100%; flex: 1; border-radius: 5px; touch-action: none; user-select: none;
  background: #101317; }
.target { cursor: grab; }
.scene:active, .target:active { cursor: grabbing; }
.error { color: var(--danger-text); padding-top: 6px; overflow: auto; max-height: 80px; }
.summary { font-family: var(--ui-mono); min-height: 34px; }
aside { grid-area: 1 / 3 / 3 / 4; padding: 0 14px 12px; border-left: 1px solid var(--border); min-width: 0; }
aside input { flex: 1; min-width: 0; font: inherit; font-weight: 600; color: inherit; border: 1px solid transparent;
  border-radius: 4px; padding: 4px; background: transparent; }
aside input:hover { border-color: var(--ui-border); }
.monitor { grid-column: 1 / 3; }
footer { padding: 0 14px; border-top: 1px solid var(--border); }
@container (max-width: 980px) {
  .workspace { align-self: start; grid-template-columns: 175px minmax(0, 1fr); grid-template-rows: 355px auto auto; }
  aside { grid-area: 3 / 1 / 4 / 3; border-top: 1px solid var(--border); border-left: none; }
  aside .settings { grid-template-columns: repeat(2, minmax(0, 1fr)); column-gap: 24px; }
}
@container (max-width: 680px) {
  .workspace { display: flex; flex-direction: column; }
  .toolbar, footer { flex-wrap: wrap; padding-block: 6px; }
  .wide { height: 330px; order: -1; }
  .roster { max-height: 240px; border: none; }
  aside .settings { grid-template-columns: auto; }
}
</style>
