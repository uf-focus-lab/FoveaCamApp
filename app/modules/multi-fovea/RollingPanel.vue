<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import UiPageBar from "@src/ui/UiPageBar.vue";
import UiCameraMark from "@src/ui/UiCameraMark.vue";
import { computed, nextTick, onScopeDispose, ref, shallowRef, toRefs, watch, watchEffect } from "vue";
import { ROLE } from "@lib/camera-config";
import type { TrackingKernel } from "core/Tracker";
import type { Point2d, Rect } from "core/Geometry";
import type { FrameFeed, Session } from "@lib/orchestrator/client";
import { surface } from "@lib/surface/client";
import { deepEqual } from "@lib/store-patch";
import UiButton from "@src/ui/UiButton.vue";
import MotionStatusTag from "@src/components/MotionStatusTag.vue";
import { useOutputOff } from "@src/components/controller-session";
import StateGlyph from "@src/components/StateGlyph.vue";
import { targetFaultTitle } from "./fault-title";
import FaultTag from "./FaultTag.vue";
import { markText, tourState } from "./tour-state";
import UiToggle from "@src/ui/UiToggle.vue";
import UiSegmented from "@src/ui/UiSegmented.vue";
import AutoSelectControls from "./AutoSelectControls.vue";
import TourJumpControls from "./TourJumpControls.vue";
import { useAutoDetection } from "./auto-detection";
import { AutoSelector } from "./auto-selector";
import TargetVergence from "./TargetVergence.vue";
import VisitInspector from "./VisitInspector.vue";
import TourMonitors from "./TourMonitors.vue";
import RollingWide from "./RollingWide.vue";
import RollingWideControls from "./RollingWideControls.vue";
import TargetThumb from "./TargetThumb.vue";
import TargetSymbol from "./TargetSymbol.vue";
import TargetModes from "./TargetModes.vue";
import { residualTitle } from "@modules/mirror-link/residual";
import { mirrors, useMirrorPaths } from "./mirror-paths";
import { useGallery } from "./gallery";
import { useTargetFrames } from "./target-frames";
import { StripOrientation, stripAxis } from "./strip-axis";
import { useRollingSteering, useRollingSync } from "./rolling-sync";
import { NO_FIELD, targetConnector, centeredBox, centerOf, fixedAim, foveaBox, monoEye, trackAim, widePoint, targetBadges, type TargetBadge } from "./rolling-view";
import type { MultiFoveaContract } from "./contract";
import { defaultTarget, PROGRAM_LABEL, ROLLING_LIMITS } from "./planner/defaults";
import { loopRate } from "./tour-rates";
import { lastOk, useFreshExposures } from "./fresh-exposures";
import { useStalled } from "@src/composables/useStalled";
import { steady, steadyFields } from "@src/composables/steady";
import { streamFaultLines } from "@lib/orchestrator/stream-faults";
import type { TargetDefinition } from "./planner/targets";
import { assignment, isAutoMono, setAssignment, setAutoMono, type Assignment } from "./target-assignment";
import { assignMonoEyes } from "./planner/mono";

const props = defineProps<{ session: Session<MultiFoveaContract>; center?: FrameFeed | null }>();
const targets = defineModel<TargetDefinition[]>({ required: true });
const { state, telemetry } = props.session;
const status = steadyFields(() => telemetry.rolling);
const running = computed(() => status.phase === "running");
const outputOff = useOutputOff();
const wideStalled = useStalled(() => running.value, () => surface.framesOf(props.center));
const exposuresStalled = useStalled(() => running.value && targets.value.some(t => t.enabled), () => lastOk(status.exposures));
const cameraFaults = computed(() => streamFaultLines(telemetry.streamFaults).map(f => f.title));
const stalls = computed(() => [wideStalled.value && "No wide frames", exposuresStalled.value && "No exposures"].filter(s => s !== false));
const { auto_select: autoSelect, auto_select_base_hz: baseHz, auto_select_stereo: stereo } = toRefs(state);
const selector = new AutoSelector();
watchEffect(() => {
  if (!autoSelect.value) return;
  for (const t of targets.value) {
    if (!t.autoSelected) continue;
    selector.tune(t, baseHz.value, telemetry.rollingRegion);
  }
});
const reseeding = ref(false);
const EYE_TITLE: Record<string, string> = { stereo: "Stereo", L: ROLE.L, R: ROLE.R };
const tour = computed(() => tourState({ rolling: status, ready: telemetry.ready, refused: error.value || (telemetry.ready ? "" : props.session.status.error ?? ""), held: held.value,
  cameraFaults: cameraFaults.value, stalls: stalls.value }));
/** The bar says that no mirror moves, as the pads do; the stalls that follow from it say nothing more. */
const barMark = computed(() => {
  const { mark } = tour.value;
  if (outputOff.value && !recovering.value && mark?.state !== "fault") return outputOff.value;
  return mark ? { ...mark, text: recovering.value ? "" : markText(mark, status) } : null;
});
const frameWidth = computed(() => props.center?.shape[1] ?? 0);
const frameHeight = computed(() => props.center?.shape[0] ?? 0);
const frame = computed(() => ({ width: frameWidth.value, height: frameHeight.value }));
const frameRatio = computed(() => frameWidth.value && frameHeight.value ? frameWidth.value / frameHeight.value : 4 / 3);
const canAdd = computed(() => targets.value.length < ROLLING_LIMITS.maxTargets);
const region = computed(() => frameWidth.value && frameHeight.value ? telemetry.rollingRegion : null);
const selectedId = ref<string | null>(targets.value[0]?.id ?? null);
const selected = computed(() => targets.value.findIndex(t => t.id === selectedId.value));
const current = computed(() => targets.value[selected.value]);
/** The settings of the last target keep their place while none is selected. */
const placeholder = shallowRef(targets.value[0] ?? defaultTarget());
watch(current, (target) => { if (target) placeholder.value = target; }, { immediate: true });
const shown = computed(() => current.value ?? placeholder.value);
const steeringEyes = computed(() => current.value?.autoEye && current.value.eyes !== "stereo" ? "either" : current.value?.eyes);
const drag = ref<Rect>();
const dragAngle = computed(() => {
  const t = current.value;
  if (!t || !drag.value || !region.value) return;
  const offset = t.location.kind === "track" ? t.location.aimOffset : { x: 0, y: 0 };
  return fixedAim(centerOf(drag.value), offset, region.value, steeringEyes.value);
});
const steeringInput = computed(() => {
  if (!dragAngle.value || !running.value || !current.value?.enabled || pending(current.value)) return;
  const id = current.value.id;
  return { id, revision: status.revisions[id], angle: dragAngle.value };
});
const seed = computed(() => shown.value.location.kind === "track" ? shown.value.location.roi : null);
const tracks = computed(() => targets.value.map(({ id, location, enabled }) => {
  if (!running.value || !enabled || location.kind !== "track") return;
  const applied = status.targets.find(t => t.id === id);
  if (applied?.location.kind === "track" && applied.enabled && applied.location.kernel === location.kernel && deepEqual(applied.location.roi, location.roi))
    return status.tracks.find(t => t.id === id);
}));
const track = computed(() => tracks.value[selected.value]);
const reseedTitle = computed(() => !track.value ? "No applied track" : reseeding.value ? "Reseeding"
  : rows.value[selected.value]?.pending ? "Change pending" : "Reseed from the applied patch");
const assignmentOptions = [
  { value: "stereo", label: "Stereo" },
  { value: "mono", label: "Mono" },
  { value: "off", label: "Off" },
] as const;
function selectAssignment(mode: Assignment | null) {
  const t = current.value;
  if (!t || !mode) return;
  setAssignment(t, mode, () => monoEye(t, targets.value, telemetry.rollingRegion, track.value?.angle ?? undefined));
}
watchEffect(() => {
  const field = telemetry.rollingRegion;
  const aims = new Map(targets.value.map((t, i) => {
    const aim = (i === selected.value ? dragAngle.value : undefined) ?? tracks.value[i]?.angle;
    return [t.id, aim ?? undefined];
  }));
  const assigned = assignMonoEyes(targets.value, field, aims, state.auto_reorder !== false);
  for (const t of targets.value) {
    const eye = assigned.get(t.id);
    if (eye && t.eyes !== eye) t.eyes = eye;
  }
});
const { error, held, retry, revert, pending, play, stop } = useRollingSync(props.session, targets);
const recovering = computed(() => !!error.value && running.value);
useRollingSteering(props.session, () => steeringInput.value);
const kernels = computed(() => {
  const loc = current.value?.location;
  const active = loc?.kind === "track" && (!loc.kernel || loc.kernel === "auto") && track.value?.kernel;
  return [
    { value: "auto", label: active ? "Auto · " + (active === "strip" ? "LED" : "KCF") : "Auto" },
    { value: "strip", label: "LED strip" },
    { value: "kcf", label: "KCF" },
  ] as const;
});
function setKernel(kernel: TrackingKernel | null) {
  const loc = current.value.location;
  if (!kernel || loc.kind !== "track" || (loc.kernel ?? "auto") === kernel) return;
  if (track.value?.bbox) loc.roi = centeredBox(centerOf(track.value.bbox), loc.roi, frame.value);
  loc.kernel = kernel;
}
const vergence = computed(() => status.vergence?.find(v => v.id === selectedId.value));
const freshExposures = useFreshExposures(() => status.exposures);
const loopHz = computed(() => running.value && freshExposures.value ? loopRate(status.exposures) : null);
const vergenceLabel = computed(() => {
  if (drag.value) return "Hold";
  const status = vergence.value?.status;
  return !status || status === "waiting" ? "—" : status;
});
const badges = computed<TargetBadge[]>(previous => targetBadges(targets.value.map(t => t.id), previous));
const { pinned, preview, overlay, toggle } = useMirrorPaths(props.session);
const scene = ref<HTMLElement>();
const hover = shallowRef<{ id: string; tile: HTMLElement }>();
const connector = ref("");
watch(hover, (link, _, invalidate) => {
  connector.value = "";
  if (!link) return;
  let raf: number;
  const root = scene.value!;
  const wide = root.querySelector(".wide")!;
  const { tile } = link;
  function draw() {
    if (!root.contains(tile)) {
      hover.value = undefined;
      return;
    }
    const box = root.querySelector(".linked-box");
    if (box) {
      const origin = root.getBoundingClientRect();
      const card = tile.getBoundingClientRect();
      const frame = box.getBoundingClientRect();
      connector.value = targetConnector(card, frame, wide.getBoundingClientRect()).map(p => (p.x - origin.x) + "," + (p.y - origin.y)).join(" ");
    } else connector.value = "";
    raf = requestAnimationFrame(draw);
  }
  raf = requestAnimationFrame(draw);
  invalidate(() => cancelAnimationFrame(raf));
}, { flush: "post" });
const rows = steady(() => targets.value.map((target, i) => ({
  ...badges.value[i],
  label: target.label, eyes: target.eyes, enabled: target.enabled,
  hovered: hover.value?.id === target.id,
  steering: !!drag.value && i === selected.value,
  pending: running.value && pending(target),
})));
type TileMark = { state: "fault" | "warning"; title: string };
/** A target's fault, else what its last visit left. */
const tileMarks = steady(() => targets.value.map(({ id, enabled }): TileMark | undefined => {
  const fault = status.faults[id];
  if (fault) return { state: "fault", title: targetFaultTitle(fault) };
  const residual = running.value && enabled ? status.hops?.[id]?.residual : null;
  if (residual && !residual.clean) return { state: "warning", title: residualTitle(residual) };
}));
const list = ref<HTMLElement>();
function select(id: string | null) {
  selectedId.value = id;
  nextTick(() => list.value?.querySelector(".selected")?.scrollIntoView({ block: "nearest", inline: "nearest" }));
}
const gallery = useGallery(() => rows.value, () => selectedId.value, select);
/** The wide picture that is up, or null. */
const lookWide = async () => props.center ? (await surface.snapshot([props.center.ring]))[0] ?? null : null;
const frames = useTargetFrames(props.session, undefined, () => drag.value ? selectedId.value : null);
const foveas = computed(() => {
  const t = current.value;
  if (!t?.enabled || !running.value) return [];
  return (["L", "R"] as const).filter(eye => t.eyes === "stereo" || t.eyes === eye)
    .map(eye => ({ eye, tile: frames.frame(t.id, eye) }));
});
const marks = computed(() => targets.value.map((t, i) => {
  const { location } = t;
  const mark = { ...badges.value[i], autoSelected: !!t.autoSelected, eyes: t.eyes, tracked: location.kind === "track", enabled: t.enabled, fault: status.faults[t.id] };
  if (!region.value) return { ...mark, box: null, patch: null, aim: null };
  const moving = i === selected.value ? drag.value : undefined;
  const patch = location.kind === "track" ? moving ?? tracks.value[i]?.bbox ?? location.roi : null;
  const angle = moving && dragAngle.value ? dragAngle.value : location.kind === "fixed" ? location.angle
    : trackAim(centerOf(patch ?? location.roi), location.aimOffset, region.value);
  const aim = widePoint(angle, region.value);
  return { ...mark, box: foveaBox(aim, region.value, t.eyes), patch, aim };
}));

watch(autoSelect, enabled => {
  if (!enabled) selector.clear(targets.value);
});
const detectorActive = () => autoSelect.value && running.value && telemetry.ready;
watch(detectorActive, () => selector.resetBindings(), { flush: "sync" });
useAutoDetection(detectorActive, async () => region.value ? lookWide() : null, found => {
  if (!region.value) return;
  selector.update(targets.value, found, {
    frame: frame.value, field: region.value, tracks: status.tracks,
    reseed: id => { void props.session.call("reseedRolling", { id }); },
    stereo: stereo.value, baseHz: baseHz.value,
  });
}, () => { autoSelect.value = false; });
watch(() => targets.value.map(t => t.id), ids => {
  if (selectedId.value && !ids.includes(selectedId.value)) select(ids[0] ?? null);
});

type FixedStripOrientation = { revision: number; filter: StripOrientation; angleDeg: number };
let orientations = new WeakMap<TargetDefinition, FixedStripOrientation>();
watch(running, () => { orientations = new WeakMap(); }, { flush: "sync" });
watch(drag, patch => { if (patch && current.value) orientations.delete(current.value); }, { flush: "sync" });
const axisWanted = computed(() => running.value && telemetry.ready && targets.value.some(t =>
  t.enabled && t.location.kind === "fixed" && t.program.kind === "strip" && t.program.autoAxis));
let axisSeen: number | undefined;
const axisTimer = setInterval(async () => {
  if (!axisWanted.value) return;
  const image = await lookWide();
  const field = region.value;
  if (!axisWanted.value || !field || !image || image.meta.seq === axisSeen) return;
  axisSeen = image.meta.seq;
  targets.value.forEach((t, i) => {
    const p = t.program;
    const revision = status.revisions[t.id];
    if (t.location.kind !== "fixed" || !t.enabled || revision === undefined || pending(t) ||
        p.kind !== "strip" || !p.autoAxis || (i === selected.value && drag.value)) {
      orientations.delete(t);
      return;
    }
    const { patch, aim } = marks.value[i];
    const point = patch ? centerOf(patch) : aim;
    if (!point) return;
    const previous = orientations.get(t);
    const angle = stripAxis(image, point, field);
    if (angle === undefined) {
      if (!previous) return;
      orientations.delete(t);
      void props.session.call("observeFixedStripAxis", { id: t.id, revision, angleDeg: null }).catch(() => {});
      return;
    }
    const sample = previous?.revision === revision ? previous :
      { revision, filter: new StripOrientation(), angleDeg: p.profile.scan_axis_deg };
    sample.angleDeg = sample.filter.update(angle, sample.angleDeg);
    orientations.set(t, sample);
    void props.session.call("observeFixedStripAxis", { id: t.id, revision, angleDeg: sample.angleDeg }).catch(() => {});
  });
}, 100);
onScopeDispose(() => clearInterval(axisTimer));

function setMotion(mode: "track" | "fixed") {
  const location = current.value.location;
  if (location.kind === mode || !region.value) return;
  if (location.kind === "track") {
    const point = centerOf(track.value?.bbox ?? location.roi);
    current.value.location = { kind: "fixed", angle: fixedAim(point, location.aimOffset, region.value, steeringEyes.value) };
  } else {
    current.value.location = {
      kind: "track", aimOffset: { x: 0, y: 0 }, maxAgeUs: 150_000, maxSpeedRadS: ROLLING_LIMITS.maxSpeedRadS,
      roi: centeredBox(widePoint(location.angle, region.value), { width: 64, height: 64 }, frame.value),
    };
  }
}

function place(box: Rect) {
  if (current.value?.autoSelected || !region.value) return;
  const loc = current.value?.location;
  if (loc?.kind === "track") {
    loc.roi = box;
    return;
  }
  const angle = fixedAim(centerOf(box), { x: 0, y: 0 }, region.value, steeringEyes.value);
  if (loc) loc.angle = angle;
  else add(angle);
}

function add(angle?: Point2d) {
  if (!canAdd.value) return;
  const target = defaultTarget(angle);
  targets.value.push(target);
  select(target.id);
}

function reset() {
  const managed = autoSelect.value ? targets.value.filter(t => t.autoSelected) : [];
  const manual = [defaultTarget()].slice(0, ROLLING_LIMITS.maxTargets - managed.length);
  targets.value.splice(0, targets.value.length, ...manual, ...managed);
  select(targets.value[0].id);
}

function remove(i: number) {
  if (autoSelect.value && targets.value[i].autoSelected) return;
  const [removed] = targets.value.splice(i, 1);
  if (removed.id === selectedId.value) select(targets.value[Math.min(i, targets.value.length - 1)]?.id ?? null);
}

async function reseed() {
  reseeding.value = true;
  try {
    await props.session.call("reseedRolling", { id: current.value.id });
  } finally {
    reseeding.value = false;
  }
}
</script>

<template>
  <section class="ui-controls native-controls desk">
    <div ref="scene" class="scene" :style="{ '--frame-ratio': frameRatio }">
      <div class="stage">
        <RollingWide :feed="center" :faults="telemetry.streamFaults" :frame="frame" :region="region" :steering-eyes="steeringEyes" :marks="marks" :selected="selected"
          :paths="overlay" :hovered="hover?.id" :can-add="canAdd" @select="select" @place="place" @drag="drag = $event">
          <template #header>
            <UiButton icon="gallery" aria-label="Target gallery" title="Open target gallery" class="gallery ui-small" @click="gallery.open()" />
            <span class="loop-rate" title="Tours per second, from the first target's exposures">
              Loop rate <span class="rate-value">{{ loopHz == null ? '—' : `${loopHz.toFixed(1)} Hz` }}</span>
            </span>
            <RollingWideControls :session="session" />
            <UiButton v-for="{ eye, label, color } in mirrors" :key="eye" class="path-toggle ui-small"
              :title="label" :aria-label="label" :pressed="pinned[eye]" :style="{ '--trace': color }"
              @mouseenter="preview = eye" @mouseleave="preview = undefined" @click="toggle(eye)">
              <UiCameraMark :role="eye" />
              <svg viewBox="0 0 16 8" aria-hidden="true">
                <path d="M1 6C5 6 4 2 8 2S11 6 15 6" :stroke-dasharray="eye === 'R' ? '2 2' : '4 2'" />
              </svg>
            </UiButton>
          </template>
          <template #tooltip>
            <TargetModes v-if="current" :key="current.id" compact :target="current" :can-track="!!region" :field="region"
              @motion="setMotion" />
          </template>
        </RollingWide>
      </div>
      <div class="roster">
        <div class="target-actions">
          <span class="tour" :title="tour.button.title">
            <UiButton :variant="tour.button.running ? 'running' : 'primary'" :icon="tour.button.icon" :pending="tour.button.pending"
              :disabled="!tour.button.action && !tour.button.pending" :aria-label="tour.button.title" :title="tour.button.title"
              @click="tour.button.action === 'stop' ? stop() : tour.button.action && play()">{{ tour.button.icon === "stop" ? "Stop" : "Start" }}</UiButton>
          </span>
          <span class="tour-status">
            <MotionStatusTag :status="barMark" />
            <span class="recovery" :class="{ hidden: !recovering }">
              <UiButton icon="reset" variant="quiet" aria-label="Revert" title="Restore the last applied targets"
                :disabled="!recovering" @click="revert" />
              <UiButton icon="refresh" variant="quiet" aria-label="Retry" :title="error ? 'Retry · ' + error : 'Retry'"
                :disabled="!recovering" @click="retry" />
            </span>
          </span>
          <strong class="text-heading targets-word">Targets</strong><span class="count" title="Targets">{{ targets.length }}/{{ ROLLING_LIMITS.maxTargets }}</span>
          <AutoSelectControls v-model:enabled="autoSelect" v-model:base-hz="baseHz" v-model:stereo="stereo" />
          <label class="auto-order" title="Reorder each pass for the fastest tour · off follows the list">
            <span><span class="word">Auto </span>reorder</span> <UiToggle v-model="session.state.auto_reorder" label="Auto reorder" title="Reorder each pass for the fastest tour · off follows the list" />
          </label>
          <TourJumpControls v-model:jump-ms="session.state.tour_jump_ms" v-model:quality="session.state.tour_quality"
            :hops="status.hops" :running="running" />
          <UiButton class="labelled" icon="plus" aria-label="Add target" title="Add target" :disabled="!canAdd" @click="add()">Add</UiButton>
          <UiButton class="labelled" icon="reset" aria-label="Reset targets" title="Reset to the default target" @click="reset">Reset</UiButton>
        </div>
        <div ref="list" class="targets">
          <div v-if="!rows.length" class="tile none" :title="region ? 'Click Center Wide to add a target' : NO_FIELD">
            <svg viewBox="0 0 40 30" role="img" aria-label="No targets: click Center Wide to add one"><rect x="7" y="5" width="20" height="15" /><path d="M21 13l4.500 12 2-5 5-2z" /></svg>
          </div>
          <div v-for="(row, i) in rows" :key="row.id" class="tile"
            @mouseenter="hover = { id: row.id, tile: $event.currentTarget as HTMLElement }" @mouseleave="hover = undefined"
            :class="{ selected: row.id === selectedId, off: !row.enabled }" :style="{ '--tint': row.color }">
            <button type="button" class="choose" :aria-pressed="row.id === selectedId"
              :aria-label="['Target ' + row.number, tileMarks[i]?.title].filter(Boolean).join(' · ')"
              :title="tileMarks[i]?.title"
              @click="select(row.id === selectedId ? null : row.id)">
              <TargetThumb :feed="center" :box="marks[i].box" />
              <span class="summary">
                <b>#{{ row.number }}</b>
                <TargetSymbol :mode="row.enabled ? row.eyes : 'off'" :title="row.enabled ? EYE_TITLE[row.eyes] : 'Off'" />
                <TargetSymbol :mode="targets[i].program.kind" :title="PROGRAM_LABEL[targets[i].program.kind]" />
                <TargetSymbol v-if="marks[i].tracked" mode="track" title="Track motion" />
                <StateGlyph v-if="tileMarks[i]?.state === 'warning'" :state="tileMarks[i]!.state" :size="11" :title="tileMarks[i]!.title" />
                <StateGlyph v-if="row.pending" :state="error ? 'fault' : 'pending'" :size="11"
                  :title="error ? 'Not applied · ' + error : 'Updating'" />
              </span>
              <FaultTag v-if="status.faults[row.id]" class="foot" :fault="status.faults[row.id]" />
              <span v-else-if="row.enabled && tracks[i]" class="track-status" :class="{ warning: tracks[i]?.reason }" :title="tracks[i]?.reason ?? undefined">{{ tracks[i]?.status }}</span>
            </button>
            <span v-if="autoSelect && targets[i].autoSelected" class="close managed" title="Automatically selected">Auto</span>
            <UiButton v-else class="close ui-small" icon="close" variant="quiet" :aria-label="'Delete target ' + row.number"
              title="Delete target" @click="remove(i)" />
          </div>
        </div>
      </div>
      <svg v-if="hover && connector" class="connector" aria-hidden="true">
        <polyline :points="connector" :stroke="rows.find(r => r.hovered)?.color" />
      </svg>
    </div>

    <aside class="config" aria-label="Multi Tracking controls">
      <UiPageBar class="config-title">
        <strong class="text-heading"><span class="word">Target </span><b :style="{ '--tint': rows[selected]?.color }">#{{ rows[selected]?.number ?? "–" }}</b></strong>
        <span v-if="current?.autoSelected" class="target-type">{{ current.program.kind === 'strip' ? '2D strip' : '1D ring' }} · Auto</span>
        <fieldset class="assignment-controls" :disabled="!current" :title="current ? undefined : 'Choose a target first'">
          <UiSegmented wide label="Fovea assignment" :options="assignmentOptions" :model-value="current ? assignment(current) : null"
            @update:model-value="selectAssignment" />
          <label class="assignment-auto" title="Let the tour choose the fovea for this target">
            Auto <UiToggle label="Automatic mono fovea assignment" title="Let the tour choose the fovea for this target" :model-value="!!current && isAutoMono(current)"
              :disabled="!current || assignment(current) !== 'mono'" @update:model-value="current && setAutoMono(current, $event)" />
          </label>
        </fieldset>
      </UiPageBar>
      <div class="config-scroll">
        <TourMonitors :session="session" :target="rows[selected]" :targets="rows" :definition="current"
          :fault="current && status.faults[current.id]" :foveas="foveas" />
        <fieldset :key="shown.id" class="details" :class="{ hidden: !current }" :disabled="!current">
          <TargetModes :target="shown" :can-track="!!region" :field="region" @motion="setMotion" />
          <TargetVergence :target="shown" :reason="vergence?.reason ?? undefined"
            :status="vergenceLabel" :distance-mm="vergence?.distanceMm" />
          <VisitInspector :model-value="shown" :base-hz="baseHz" rolling :field="region"
            :refusal="status.faults[shown.id]" :age-ms="track?.ageMs" :hop="running ? status.hops?.[shown.id] : undefined" :settling="rows[selected]?.pending || rows[selected]?.steering">
            <template #tracking>
              <div v-if="seed" class="tracker">
                <UiSegmented wide label="Tracking kernel"
                  :options="kernels" :model-value="shown.location.kind === 'track' && shown.location.kernel || 'auto'" @update:model-value="setKernel" />
                <span title="Tracking patch, px">{{ seed.width }}×{{ seed.height }}</span>
                <UiButton icon="crosshair" title="Center tracking patch" aria-label="Center tracking patch"
                  :disabled="!region" @click="region && place(centeredBox(region.center, seed, frame))" />
                <UiButton v-if="running" icon="refresh" :title="reseedTitle" aria-label="Reseed track"
                  :disabled="!track || reseeding || rows[selected]?.pending" @click="reseed" />
              </div>
            </template>
          </VisitInspector>
        </fieldset>
      </div>
    </aside>
  </section>
</template>

<style scoped>
.desk { --header: calc(var(--sp-8) + var(--h-caption)); background: var(--bg-panel-alt); color: var(--text); font-size: var(--fs-body);
  height: 100%; min-height: calc(24 * var(--h-row)); display: flex; container: desk / size; }
.scene {
  --gutter: var(--sp-8);
  --footer: var(--sp-8);
  --roster-scrollbar: var(--sp-8);
  --actions: calc(var(--h-control) + var(--sp-8));
  --tile-width: var(--w-label); /* all of a full tour in one row */
  --tile-height: calc(var(--tile-width) * 3 / 4);
  --frame-height: calc(100cqh - var(--header) - var(--footer));
  --picture-row: calc((var(--frame-height) - var(--actions) - var(--tile-height) - var(--roster-scrollbar)) * var(--frame-ratio) + 2 * var(--gutter));
  --row-width: min(100%, var(--picture-row));
  position: relative; container: scene / size;
  flex: 1 1 var(--picture-row); min-width: 0; display: grid; grid-template-columns: minmax(0, 1fr); grid-template-rows: auto minmax(0, 1fr);
}
.stage, .roster { grid-column: 1; justify-self: start; width: var(--row-width); min-width: 0; padding-inline: var(--gutter); }
.stage { padding-top: var(--header); }
.roster { container: roster / inline-size; display: flex; flex-direction: column; min-height: 0; padding-bottom: var(--footer); }
.connector { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none;
  fill: none; stroke-width: 1.5; stroke-linejoin: round; filter: drop-shadow(0 1px 1px #000a); }
.path-toggle { flex: none; margin-left: var(--sp-4); width: var(--w-short); padding-inline: 0; }
.path-toggle :deep(.button-label) { display: flex; align-items: center; gap: var(--sp-2); }
.path-toggle svg { width: 14px; fill: none; stroke: var(--trace); stroke-width: 1.6; stroke-linecap: round; }
.path-toggle:is(:hover, [aria-pressed="true"]) { color: var(--trace); border-color: var(--trace);
  background: color-mix(in srgb, var(--trace) 12%, var(--bg-app)); }
.gallery { order: -1; margin-right: var(--sp-8); flex: none; }
.loop-rate { flex: none; margin-left: var(--sp-12); color: var(--text-muted); font-size: var(--fs-label); }
.rate-value { display: inline-block; min-width: 7ch; text-align: right; color: var(--text); font-size: var(--fs-body); }
.target-actions, .recovery, .tracker { display: flex; align-items: center; gap: var(--sp-6); }
.target-actions { height: var(--actions); flex-shrink: 0; }
.target-actions > * { position: relative; z-index: 1; }
.auto-order { display: flex; align-items: center; gap: var(--sp-6); white-space: nowrap; color: var(--text-muted); font-size: var(--fs-label); }
.count { margin-right: auto; color: var(--text-muted); font-size: var(--fs-label); }
.targets { display: grid; grid-auto-flow: column; grid-auto-columns: min(var(--tile-width), 100%);
  gap: var(--sp-6); overflow: auto; align-content: start; min-height: var(--tile-height); scrollbar-width: thin; }
.tile { position: relative; min-width: 0; aspect-ratio: 4 / 3; border-radius: var(--radius); overflow: hidden;
  background: var(--bg-canvas); outline: 1px solid color-mix(in srgb, var(--tint) 44%, var(--border));
  outline-offset: -1px; }
.tile:is(.selected, :hover)::after { content: ""; position: absolute; inset: 0; pointer-events: none;
  border: 1px solid var(--tint); border-radius: inherit; }
.tile.selected::after { border-width: 2px; }
.tile.none { outline-style: dashed; outline-color: var(--border-strong); }
.none svg { display: block; inline-size: 100%; fill: none; stroke: var(--text-muted); stroke-width: 1.2; }
.none rect { stroke-dasharray: 3 2; }
.none path { fill: var(--text); stroke: none; }
.tile.off :deep(.thumb) { opacity: .55; }
.choose { display: block; width: 100%; height: 100%; cursor: pointer; text-align: left;
  background: none; color: inherit; border: 0; padding: 0; font: inherit; }
.choose :deep(.thumb) { position: absolute; inset: 0; outline: none; }
.tile:has(.choose:focus-visible)::after { content: ""; position: absolute; inset: 0; pointer-events: none;
  border: 2px solid var(--ui-accent); border-radius: inherit; }
/* The number and the marks in one chip; a track's state, when it has one, at the foot. */
.summary, .track-status { position: absolute; left: 0; box-sizing: border-box; max-width: 100%; padding: var(--sp-2) var(--sp-4);
  background: #090b0ec9; border-radius: var(--radius); color: #edf0f5; font-size: var(--fs-label); white-space: nowrap; }
.summary { top: 0; display: flex; align-items: center; gap: var(--sp-2); }
.foot { position: absolute; inset: auto auto 0 0; }
.track-status { bottom: 0; overflow: hidden; text-overflow: ellipsis; }
b { color: var(--tint); }
.summary > svg { flex: none; height: 13px; width: 13px; color: var(--tint); }
.close { position: absolute; bottom: 0; right: 0; background: #090b0ec9; color: #edf0f5; }
.close:not(.managed) { opacity: 0; }
.tile:is(:hover, :focus-within, .selected) > .close { opacity: 1; }
.managed { border-radius: var(--radius); font-size: var(--fs-label); padding: var(--sp-2) var(--sp-4); pointer-events: none; }
/* A label, a mode and a slider: at its least width, and beyond its largest. It takes what the picture leaves, as long as
   its feeds and pads, which grow with it, leave the controls their height. */
.config { --lanes: calc(var(--w-label) + var(--w-select) + var(--sp-4));
  flex: 1000 0 calc(var(--lanes) + var(--w-slider-min)); --panel: calc(var(--lanes) + var(--w-slider) + var(--sp-12)); max-inline-size: max(var(--panel), (100cqb - 25 * var(--h-row)) / .875); container: config / size; min-height: 0; min-width: 0; display: flex; flex-direction: column;
  border-left: 1px solid var(--border); background: var(--bg-app); }
.config-title { white-space: nowrap; background: var(--bg-panel-alt); }
.tour { flex: none; display: grid; inline-size: var(--w-number); }
/* The mark's name and the recovery share their place. */
.tour-status { flex: none; display: grid; align-items: center; font-size: var(--fs-label); }
.tour-status > * { grid-area: 1 / 1; }
.tour-status :deep(.motion-status-tag) { margin: 0; }
.recovery { margin-inline-start: var(--sp-12); flex: none; gap: 0; justify-content: flex-end; }
.hidden { visibility: hidden; }
.target-type { overflow: hidden; text-overflow: ellipsis; color: var(--text-muted); font-size: var(--fs-label); }
.assignment-controls, .assignment-auto { display: flex; align-items: center; gap: var(--sp-4); }
.assignment-controls { margin: 0 0 0 auto; border: 0; padding: 0; min-width: 0; font-size: var(--fs-label); color: var(--text-muted); }
@container config (width < 380px) { .word { display: none; } }
.config-scroll { flex: 1; min-height: 0; overflow-y: auto; padding: var(--sp-8); display: flex; flex-direction: column; }
.config-scroll > :deep(*) { flex: none; }
.tracker { color: var(--text-muted); font-size: var(--fs-label); font-variant-numeric: tabular-nums; }
.tracker > :first-child { flex: 1; }
.details { border: 0; margin: 0; padding: var(--sp-4) 0 0; min-width: 0; box-sizing: border-box; inline-size: 100%; max-inline-size: calc(var(--panel) - 2 * var(--sp-8)); display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--sp-4); }
.warning { color: var(--warn); }
@container roster (width < 850px) {
  .labelled { padding-inline: 0; width: var(--h-control); flex: none; }
  .labelled :deep(.button-label) { display: none; }
}
@container roster (width < 700px) {
  .target-actions { gap: var(--sp-4); }
  .targets-word { display: none; }
  .recovery { margin-inline-start: 0; }
  .auto-order > span { text-transform: capitalize; }
  .auto-order .word { display: none; }
}
/* The picture leaves room under it there: what steers the tour takes a second line. */
@container roster (width < 520px) {
  .target-actions { height: auto; flex-wrap: wrap; padding-block: var(--sp-4); }
}
@container scene (aspect-ratio >= 4/3) {
  .stage { grid-row: 1 / -1; width: min(100%, var(--frame-height) * var(--frame-ratio) + 2 * var(--gutter)); }
  .roster { grid-column: 2; grid-row: 1 / -1; width: var(--w-slider-min); padding-inline: var(--sp-8);
    background: var(--bg-app); border-left: 1px solid var(--border); }
  .target-actions { height: auto; flex-wrap: wrap; gap: var(--sp-4); padding-block: var(--sp-8); }
  .auto-order { order: 1; width: 100%; justify-content: space-between; }
  .targets { grid-auto-flow: row; grid-auto-columns: minmax(0, 1fr); min-height: 0; }
}
</style>
