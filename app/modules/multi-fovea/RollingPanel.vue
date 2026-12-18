<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, toRefs, watch, watchEffect } from "vue";
import type { TrackingKernel } from "core/Tracker";
import type { Rect } from "core/Geometry";
import { payloadToMat, type Session, type StreamPayload } from "@lib/orchestrator/client";
import { deepEqual } from "@lib/store-patch";
import UiButton from "@src/ui/UiButton.vue";
import UiIcon from "@src/ui/UiIcon.vue";
import UiNumberField from "@src/ui/UiNumberField.vue";
import UiToggle from "@src/ui/UiToggle.vue";
import UiSegmented from "@src/ui/UiSegmented.vue";
import AutoSelectControls from "./AutoSelectControls.vue";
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
import { mirrors, useMirrorPaths } from "./mirror-paths";
import { useGallery } from "./gallery";
import { useTargetFrames } from "./target-frames";
import { StripOrientation, stripAxis } from "./strip-axis";
import { useRollingSteering, useRollingSync } from "./rolling-sync";
import { targetConnector, centeredBox, centerOf, fixedAim, foveaBox, monoEye, trackAim, widePoint, targetBadges, type TargetBadge } from "./rolling-view";
import { MAX_EXPOSURE_OFFSET_US, type MultiFoveaContract } from "./contract";
import { suggestedTrackAgeUs } from "./planner/rig";
import { rigTargets, ROLLING_LIMITS, scanDefaultProfile } from "./planner/defaults";
import type { ScanAmplitudeRange, ScanLimitRequest } from "./planner/scan-limit";
import type { TargetDefinition } from "./planner/targets";
import { assignment, isAutoMono, setAssignment, setAutoMono, type Assignment } from "./target-assignment";
import { assignMonoEyes } from "./planner/mono";

const props = defineProps<{ session: Session<MultiFoveaContract>; center?: StreamPayload | null }>();
const targets = defineModel<TargetDefinition[]>({ required: true });
const { state, telemetry } = props.session;
const status = computed(() => telemetry.rolling);
const running = computed(() => status.value.phase === "running");
const exposureOffsetUs = computed(() => running.value ? status.value.triggerDelayUs ?? 0
  : props.session.state.exposure_offset_us ?? status.value.calibratedTriggerDelayUs ?? 0);
const changingExposureOffset = ref(false);
const exposureOffsetError = ref("");
const exposureOffsetEdit = ref(0);
const canSetExposureOffset = computed(() => telemetry.ready && status.value.available &&
  (status.value.phase === "idle" || running.value) && !changingExposureOffset.value);
async function setExposureOffset(offsetUs: number | null) {
  if (!canSetExposureOffset.value) return;
  changingExposureOffset.value = true;
  exposureOffsetError.value = "";
  try {
    const result = await props.session.call("setExposureOffset", { offsetUs });
    if (!result.ok) throw new Error(result.reason);
  } catch (error) {
    exposureOffsetError.value = error instanceof Error ? error.message : String(error);
    exposureOffsetEdit.value++;
  } finally {
    changingExposureOffset.value = false;
  }
}
const templateScans = new WeakMap<TargetDefinition["program"], ReturnType<typeof scanDefaultProfile>>();
function rememberScan(target: TargetDefinition) {
  const { program } = target;
  if (target.autoSelected || program.kind === "object") return;
  templateScans.set(program, scanDefaultProfile(program.profile));
}
targets.value.forEach(rememberScan);
watchEffect(() => {
  const defaults = telemetry.rollingScanDefaults;
  for (const target of targets.value) {
    const { program, eyes } = target;
    if (program.kind === "object") continue;
    const template = templateScans.get(program);
    if (!template) continue;
    const { profile } = program;
    if (profile.scan_amp !== template.scan_amp || profile.scan_hz !== template.scan_hz) {
      templateScans.delete(program);
      continue;
    }
    const calibrated = defaults?.[eyes][program.kind];
    if (!calibrated) continue;
    const next = scanDefaultProfile(calibrated);
    if (!deepEqual(template, next)) {
      templateScans.set(program, next);
      Object.assign(profile, next);
    }
  }
});
const { auto_select: autoSelect, auto_select_base_hz: baseHz, auto_select_stereo: stereo } = toRefs(state);
const selector = new AutoSelector();
watchEffect(() => {
  if (!autoSelect.value) return;
  const field = telemetry.rollingRegion;
  for (const t of targets.value) {
    if (!t.autoSelected) continue;
    const { location } = t;
    const aim = location.kind === "fixed" ? location.angle :
      status.value.tracks.find(track => track.id === t.id)?.angle ??
      (field && trackAim(centerOf(location.roi), location.aimOffset, field));
    selector.tune(t, baseHz.value, telemetry.rollingScanDefaults, field, aim);
  }
});
const reseeding = ref(false);
const tour = computed(() => {
  const { phase, available, error: fault } = status.value;
  const reason = error.value || fault;
  if (!telemetry.ready && !reason && phase !== "fault")
    return { icon: "play", tone: "", title: "Starting", pending: true, run: undefined };
  if (!telemetry.ready || !available || phase === "fault")
    return { icon: "error", tone: "danger", title: reason || "Tour unavailable", run: undefined };
  if (phase === "stopping") return { icon: "stop", tone: "", title: "Stopping", pending: true, run: undefined };
  if (phase === "running" || phase === "starting")
    return { icon: "stop", tone: "ok", title: phase === "starting" ? "Starting · Stop tour" : "Stop tour", run: stop };
  return { icon: "play", tone: reason && !held.value ? "warn" : "", title: reason ? "Start tour · " + reason : "Start tour", run: play };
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
  return { id, revision: status.value.revisions[id], angle: dragAngle.value };
});
const seed = computed(() => current.value?.location.kind === "track" ? current.value.location.roi : null);
const tracks = computed(() => targets.value.map(({ id, location, enabled }) => {
  if (!running.value || !enabled || location.kind !== "track") return;
  const applied = status.value.targets.find(t => t.id === id);
  if (applied?.location.kind === "track" && applied.enabled && applied.location.kernel === location.kernel && deepEqual(applied.location.roi, location.roi))
    return status.value.tracks.find(t => t.id === id);
}));
const track = computed(() => tracks.value[selected.value]);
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
// Bring the track horizon up to date before the roster watcher submits a scan edit.
watch(() => new Map(targets.value.map(target => [target.id, trackAgeBudgetUs(target)])), (budgets, previous) => {
  for (const target of targets.value) {
    const budget = budgets.get(target.id);
    if (budget !== undefined && budget !== previous?.get(target.id)) allowTrackTime(target, budget);
  }
}, { immediate: true });
const { error, held, retry, revert, pending, play, stop } = useRollingSync(props.session, targets);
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
const vergence = computed(() => status.value.vergence?.find(v => v.id === selectedId.value));
const amplitudeRange = ref<ScanAmplitudeRange>();
const scanQuery = computed<ScanLimitRequest | undefined>(previous => {
  const t = current.value;
  if (!telemetry.ready || !status.value.available || !t || t.program.kind === "object") return;
  const { scan_mode, scan_hz, scan_ratio, scan_axis_deg, scan_invert } = t.program.profile;
  const { location } = t;
  const aim = location.kind === "fixed" ? location.angle : track.value?.angle ??
    (region.value && trackAim(centerOf(location.roi), location.aimOffset, region.value));
  if (!aim) return;
  const center = location.kind === "track"
    ? { x: Math.round(aim.x * 1000) / 1000, y: Math.round(aim.y * 1000) / 1000 }
    : { x: aim.x, y: aim.y };
  const distanceMm = t.autoVergence ? vergence.value?.distanceMm ?? null : t.distanceMm;
  const query = { eyes: t.eyes, center, distanceMm, profile: { scan_mode, scan_hz, scan_ratio, scan_axis_deg, scan_invert } };
  return deepEqual(previous, query) ? previous : query;
});
let nextEstimateMs = 0;
watch([scanQuery, () => telemetry.rollingScanDefaults], ([query], [previous], invalidate) => {
  if (!query || query.profile.scan_mode !== previous?.profile.scan_mode || query.profile.scan_hz !== previous?.profile.scan_hz)
    amplitudeRange.value = undefined;
  if (!query) return;
  let active = true;
  const read = async () => {
    nextEstimateMs = performance.now() + 100;
    const bound = await props.session.call("scanAmplitudeLimit", query).catch(() => null);
    if (active) amplitudeRange.value = bound ?? undefined;
  };
  const timer = setTimeout(read, amplitudeRange.value == null ? 0 : Math.max(0, nextEstimateMs - performance.now()));
  invalidate(() => { active = false; clearTimeout(timer); });
}, { immediate: true });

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
const rows = computed(() => targets.value.map((target, i) => ({
  ...badges.value[i],
  label: target.label, eyes: target.eyes, enabled: target.enabled,
  hovered: hover.value?.id === target.id,
  steering: !!drag.value && i === selected.value,
  pending: running.value && pending(target),
})));
const list = ref<HTMLElement>();
function select(id: string | null) {
  selectedId.value = id;
  nextTick(() => list.value?.querySelector(".selected")?.scrollIntoView({ block: "nearest", inline: "nearest" }));
}
const gallery = useGallery(() => rows.value, () => selectedId.value, select);
const frames = useTargetFrames(props.session, undefined, () => drag.value ? selectedId.value : null, () => props.center);
const foveas = computed(() => {
  const t = current.value;
  if (!t?.enabled || !running.value) return [];
  return (["L", "R"] as const).filter(eye => t.eyes === "stereo" || t.eyes === eye)
    .map(eye => ({ eye, payload: frames.frame(t.id, eye) }));
});
const marks = computed(() => targets.value.map((t, i) => {
  const { location } = t;
  const mark = { ...badges.value[i], autoSelected: !!t.autoSelected, eyes: t.eyes, tracked: location.kind === "track", enabled: t.enabled };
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
useAutoDetection(detectorActive, () => region.value ? props.center : null, found => {
  if (!region.value) return;
  selector.update(targets.value, found, {
    frame: frame.value, field: region.value, tracks: status.value.tracks,
    reseed: id => { void props.session.call("reseedRolling", { id }).catch(() => {}); },
    stereo: stereo.value, baseHz: baseHz.value, defaults: telemetry.rollingScanDefaults,
  });
}, () => { autoSelect.value = false; });
watch(() => targets.value.map(t => t.id), ids => {
  if (selectedId.value && !ids.includes(selectedId.value)) select(ids[0] ?? null);
});

type FixedStripOrientation = { revision: number; filter: StripOrientation; angleDeg: number };
let orientations = new WeakMap<TargetDefinition, FixedStripOrientation>();
watch(running, () => { orientations = new WeakMap(); }, { flush: "sync" });
watch(drag, patch => { if (patch && current.value) orientations.delete(current.value); }, { flush: "sync" });
let lastAxisSample = 0;
watch(() => props.center, payload => {
  const now = performance.now();
  const field = region.value;
  if (!running.value || !field || !payload || now - lastAxisSample < 90) return;
  lastAxisSample = now;
  const image = payloadToMat(payload);
  if (!image) return;
  targets.value.forEach((t, i) => {
    const p = t.program;
    const revision = status.value.revisions[t.id];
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
});

function trackAgeBudgetUs(target: TargetDefinition) {
  if (target.location.kind !== "track") return 0;
  try {
    return suggestedTrackAgeUs(target, { triggerDelayUs: exposureOffsetUs.value, responseDelayUs: status.value.responseDelayUs, kinetics: status.value.kinetics },
      telemetry.wideControls?.fps?.value);
  } catch {
    return 0; // The exposure window can be temporarily invalid while editing.
  }
}

function allowTrackTime(target: TargetDefinition, budgetUs = trackAgeBudgetUs(target)) {
  const { location } = target;
  if (location.kind === "track" && location.maxAgeUs < budgetUs) location.maxAgeUs = budgetUs;
}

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
    allowTrackTime(current.value);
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

function add(angle = { x: 0, y: 0 }) {
  if (!canAdd.value) return;
  const target = rigTargets()[0];
  target.id = crypto.randomUUID();
  target.location = { kind: "fixed", angle };
  targets.value.push(target);
  select(target.id);
}

function programChanged() {
  rememberScan(current.value);
  allowTrackTime(current.value);
}

function reset() {
  const defaults = rigTargets(2_000, telemetry.rollingScanDefaults);
  defaults.forEach(t => { t.id = crypto.randomUUID(); });
  const managed = autoSelect.value ? targets.value.filter(t => t.autoSelected) : [];
  const manual = defaults.slice(0, ROLLING_LIMITS.maxTargets - managed.length);
  targets.value.splice(0, targets.value.length, ...manual, ...managed);
  targets.value.forEach(rememberScan);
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
    await props.session.call("reseedRolling", { id: current.value.id }).catch(() => {});
  } finally {
    reseeding.value = false;
  }
}
</script>

<template>
  <section class="ui-controls native-controls desk">
    <div ref="scene" class="scene" :style="{ '--frame-ratio': frameRatio }">
      <div class="stage">
        <RollingWide :payload="center" :frame="frame" :region="region" :steering-eyes="steeringEyes" :marks="marks" :selected="selected"
          :paths="overlay" :hovered="hover?.id" :can-add="canAdd" @select="select" @place="place" @drag="drag = $event">
          <template #header>
            <UiButton icon="gallery" aria-label="Target gallery" title="Open target gallery" class="gallery" @click="gallery.open()" />
            <span v-if="status.dynamics" class="filter" :title="[
              'Baseline motion · ' + status.dynamics.reason, status.dynamics.revision
            ].filter(Boolean).join(' · ')">LPF {{ status.dynamics.lpf }}{{ status.dynamics.mode === 'shadow' ? ' · Sim' : '' }}</span>
            <span class="loop-rate" title="Completed passes per second on the controller clock">
              Loop rate <span class="rate-value">{{ status.loopHz == null ? '—' : `${status.loopHz.toFixed(1)} Hz` }}</span>
            </span>
            <RollingWideControls :session="session" />
            <UiButton v-for="{ eye, label, color } in mirrors" :key="eye" class="path-toggle"
              :title="label" :aria-label="label" :pressed="pinned[eye]" :style="{ '--trace': color }"
              @mouseenter="preview = eye" @mouseleave="preview = undefined" @click="toggle(eye)">
              {{ eye }}
              <svg viewBox="0 0 16 8" aria-hidden="true">
                <path d="M1 6C5 6 4 2 8 2S11 6 15 6" :stroke-dasharray="eye === 'R' ? '2 2' : '4 2'" />
              </svg>
            </UiButton>
          </template>
          <template #tooltip>
            <TargetModes v-if="current" :key="current.id" compact :target="current" :can-track="!!region" :scan-defaults="telemetry.rollingScanDefaults"
              @motion="setMotion" @program-changed="programChanged" />
          </template>
        </RollingWide>
      </div>
      <div class="roster">
        <div class="target-actions">
          <strong>Targets</strong><span class="count">{{ targets.length }}/{{ ROLLING_LIMITS.maxTargets }}</span>
          <AutoSelectControls v-model:enabled="autoSelect" v-model:base-hz="baseHz" v-model:stereo="stereo" />
          <label class="auto-order" title="Optimize each pass for phase, camera readiness and angular travel. Off follows the list.">
            Auto reorder <UiToggle v-model="session.state.auto_reorder" label="Auto reorder" />
          </label>
          <UiButton icon="plus" aria-label="Add target" title="Add target" :disabled="!canAdd" @click="add()">Add</UiButton>
          <UiButton icon="reset" aria-label="Reset targets" title="Restore the three default targets" @click="reset">Reset</UiButton>
        </div>
        <div ref="list" class="targets">
          <div v-for="(row, i) in rows" :key="row.id" class="tile"
            @mouseenter="hover = { id: row.id, tile: $event.currentTarget as HTMLElement }" @mouseleave="hover = undefined"
            :class="{ selected: row.id === selectedId, off: !row.enabled }" :style="{ '--tint': row.color }">
            <button type="button" class="choose" :aria-pressed="row.id === selectedId" :aria-label="'Target ' + row.number"
              @click="select(row.id === selectedId ? null : row.id)">
              <TargetThumb :payload="center" :box="marks[i].box" />
              <b class="target-id">#{{ row.number }}<UiIcon v-if="status.lastSkip?.targetId === row.id" name="warning" :size="11"
                class="skipped" :title="status.lastSkip.reason" /></b>
              <span class="summary">
                <TargetSymbol :mode="row.enabled ? row.eyes : 'off'" :title="row.enabled ? row.eyes : 'Off'" />
                <TargetSymbol :mode="targets[i].program.kind" :title="targets[i].program.kind === 'strip' ? 'Linear scan' : targets[i].program.kind" />
                <TargetSymbol v-if="marks[i].tracked" mode="track" title="Track motion" />
                <span v-if="row.pending" class="warning">{{ error ? "Not applied" : "Updating" }}</span>
                <span v-else-if="row.enabled && tracks[i]" :class="{ warning: tracks[i]?.reason }" :title="tracks[i]?.reason ?? ''">{{ tracks[i]?.status }}</span>
              </span>
            </button>
            <span v-if="autoSelect && targets[i].autoSelected" class="close managed" title="Automatically selected">Auto</span>
            <UiButton v-else class="close" icon="close" variant="quiet" :aria-label="'Remove target ' + row.number"
              title="Remove target" @click="remove(i)" />
          </div>
        </div>
      </div>
      <svg v-if="hover && connector" class="connector" aria-hidden="true">
        <polyline :points="connector" :stroke="rows.find(r => r.hovered)?.color" />
      </svg>
    </div>

    <aside class="config" aria-label="Multi Tracking controls">
      <header class="config-title">
        <UiButton class="tour" :class="tour.tone" :icon="tour.icon" variant="quiet" :pending="tour.pending"
          :aria-disabled="!tour.run || undefined" :aria-label="tour.title" :title="tour.title" @click="tour.run?.()" />
        <template v-if="current">
          <strong>Target <b :style="{ '--tint': rows[selected].color }">#{{ rows[selected].number }}</b></strong>
          <span v-if="current.autoSelected" class="target-type">{{ current.program.kind === 'strip' ? '2D strip' : '1D ring' }} · Auto</span>
          <div class="assignment-controls">
            <UiSegmented label="Fovea assignment" :options="assignmentOptions" :model-value="assignment(current)"
              @update:model-value="selectAssignment" />
            <label class="assignment-auto" title="Let the tour choose the fovea for this target">
              Auto <UiToggle label="Automatic mono fovea assignment" :model-value="isAutoMono(current)"
                :disabled="assignment(current) !== 'mono'" @update:model-value="setAutoMono(current, $event)" />
            </label>
          </div>
        </template>
      </header>
      <div class="config-scroll">
        <div v-if="error && running" class="recovery">
          <UiButton icon="reset" title="Restore the last applied targets" @click="revert">Revert</UiButton>
          <UiButton icon="refresh" :title="'Retry · ' + error" @click="retry">Retry</UiButton>
        </div>
        <TourMonitors :session="session" :target="rows[selected]" :definition="current" :foveas="foveas"
          :pathFocus="rows.find(r => r.hovered) ?? rows[selected]" />
        <div class="exposure-offset">
          <span>Exposure offset</span>
          <UiNumberField :key="exposureOffsetEdit" label="Tour exposure offset" :model-value="exposureOffsetUs"
            :min="-MAX_EXPOSURE_OFFSET_US" :max="MAX_EXPOSURE_OFFSET_US" :digits="0" :step="10" unit="µs"
            :disabled="!canSetExposureOffset" @update:model-value="setExposureOffset" />
          <UiButton icon="reset" variant="quiet" aria-label="Use default exposure offset"
            :title="'Use default exposure offset · ' + (status.calibratedTriggerDelayUs ?? 0) + ' µs'"
            :disabled="!canSetExposureOffset || session.state.exposure_offset_us == null" @click="setExposureOffset(null)" />
          <span v-if="exposureOffsetError" class="warning" role="alert">{{ exposureOffsetError }}</span>
        </div>
        <fieldset v-if="current" :key="current.id" class="details">
          <TargetModes :target="current" :can-track="!!region" :scan-defaults="telemetry.rollingScanDefaults" @motion="setMotion" @program-changed="programChanged" />
          <TargetVergence :target="current" :reason="vergence?.reason ?? undefined"
            :status="vergenceLabel" :distance-mm="vergence?.distanceMm" />
          <VisitInspector v-model="targets[selected]" :base-hz="baseHz" rolling :field="region" :amplitude-range="amplitudeRange"
            :scan-defaults="telemetry.rollingScanDefaults" :scan-aim="scanQuery?.center"
            :trigger-delay-us="exposureOffsetUs" :response-delay-us="status.responseDelayUs" :kinetics="status.kinetics">
            <template #tracking>
              <UiSegmented v-if="current.location.kind === 'track'" label="Tracking kernel" class="kernels"
                :options="kernels" :model-value="current.location.kernel ?? 'auto'" @update:model-value="setKernel" />
              <div v-if="seed" class="info">
                <span>{{ seed.width }} × {{ seed.height }} px</span>
                <span v-if="track?.ageMs != null">{{ Math.round(track.ageMs) }} ms</span>
                <UiButton icon="crosshair" title="Center tracking patch" aria-label="Center tracking patch"
                  :disabled="!region" @click="region && place(centeredBox(region.center, seed, frame))" />
                <UiButton v-if="running" icon="refresh" title="Reseed from the applied patch" aria-label="Reseed track"
                  :disabled="!track || reseeding || rows[selected].pending" @click="reseed" />
              </div>
            </template>
          </VisitInspector>
        </fieldset>
        <div v-else class="empty">{{ targets.length ? 'No target selected' : 'No targets' }}</div>
      </div>
    </aside>
  </section>
</template>

<style scoped>
.desk { background: var(--bg-panel-alt); color: var(--text-strong); font-size: 13px;
  height: 100%; min-height: 440px; display: flex; container-type: size; }
.scene {
  --header: 43px;
  --gutter: 14px;
  --footer: 12px;
  --roster-scrollbar: 8px;
  --actions: 44px;
  --tile-width: 140px;
  --tile-height: calc(var(--tile-width) * 3 / 4);
  --frame-height: calc(100cqh - var(--header) - var(--footer));
  --row-width: min(100%, (var(--frame-height) - var(--actions) - var(--tile-height) - var(--roster-scrollbar)) * var(--frame-ratio) + 2 * var(--gutter));
  position: relative; container: scene / size;
  flex: 1; min-width: 0; display: grid; grid-template-columns: minmax(0, 1fr); grid-template-rows: auto minmax(0, 1fr);
}
.stage, .roster { grid-column: 1; justify-self: center; width: var(--row-width); min-width: 0; padding-inline: var(--gutter); }
.stage { padding-top: var(--header); }
.roster { display: flex; flex-direction: column; min-height: 0; padding-bottom: var(--footer); }
.connector { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none;
  fill: none; stroke-width: 1.5; stroke-linejoin: round; filter: drop-shadow(0 1px 1px #000a); }
.path-toggle { flex: none; margin-left: 5px; width: 32px; padding-inline: 0; }
.path-toggle :deep(.button-label) { display: flex; align-items: center; gap: 2px; }
.path-toggle svg { width: 14px; fill: none; stroke: var(--trace); stroke-width: 1.6; stroke-linecap: round; }
.path-toggle:is(:hover, [aria-pressed="true"]) { color: var(--trace); border-color: var(--trace);
  background: color-mix(in srgb, var(--trace) 12%, var(--bg-app)); }
.gallery { order: -1; margin-right: 8px; flex: none; }
.filter, .loop-rate { flex: none; margin-left: 12px; color: var(--text-muted); font-size: 11px; }
.loop-rate { margin-right: 8px; }
.rate-value { display: inline-block; min-width: 7ch; text-align: right; color: var(--text-strong); font: 600 11px var(--font-mono); }
.target-actions, .config-title, .recovery, .info { display: flex; align-items: center; gap: 6px; }
.target-actions { height: var(--actions); flex-shrink: 0; }
.target-actions strong { font-size: 14px; }
.target-actions > * { position: relative; z-index: 1; }
.auto-order { display: flex; align-items: center; gap: 6px; white-space: nowrap; font-size: 12px; }
.count { margin-right: auto; color: var(--text-muted); }
.targets { display: grid; grid-auto-flow: column; grid-auto-columns: min(var(--tile-width), 100%);
  gap: 6px; overflow: auto; align-content: start; min-height: var(--tile-height); scrollbar-width: thin; }
.tile { position: relative; min-width: 0; aspect-ratio: 4 / 3; border-radius: 6px; overflow: hidden;
  background: var(--bg-canvas); outline: 1px solid color-mix(in srgb, var(--tint) 44%, var(--border));
  outline-offset: -1px; }
.tile:is(.selected, :hover)::after { content: ""; position: absolute; inset: 0; pointer-events: none;
  border: 1px solid var(--tint); border-radius: inherit; }
.tile.selected::after { border-width: 2px; }
.tile.off :deep(.thumb) { opacity: .55; }
.choose { display: block; width: 100%; height: 100%; cursor: pointer; text-align: left;
  background: none; color: inherit; border: 0; padding: 0; font: inherit; }
.choose :deep(.thumb) { position: absolute; inset: 0; outline: none; }
.tile:has(.choose:focus-visible)::after { content: ""; position: absolute; inset: 0; pointer-events: none;
  border: 2px solid var(--ui-accent); border-radius: inherit; }
.target-id, .summary { position: absolute; left: 5px; background: #090b0ec9; border-radius: 3px; padding: 2px 4px; }
.target-id { top: 5px; }
b { color: var(--tint); }
.summary { bottom: 5px; max-width: calc(100% - 10px); display: flex; align-items: center; gap: 4px;
  color: #edf0f5; font-size: 10px; white-space: nowrap; box-sizing: border-box; }
.summary > svg { flex: none; height: 13px; width: 13px; color: var(--tint); }
.summary > span { text-overflow: ellipsis; overflow: hidden; }
.close { position: absolute; top: 5px; right: 5px; --ui-control-height: 20px;
  background: #090b0ec9; color: #edf0f5; }
.managed { border-radius: 3px; font-size: 10px; padding: 2px 4px; pointer-events: none; }
.config { flex: 0 0 420px; container: config / inline-size; min-height: 0; min-width: 0; display: flex; flex-direction: column;
  border-left: 1px solid var(--border-strong); background: var(--bg-app); }
.config-title { flex: none; min-height: 38px; padding-inline: 16px; white-space: nowrap;
  border-bottom: 1px solid var(--border); background: var(--bg-panel-alt); }
.tour { flex: none; --ui-control-height: 24px; width: 24px; padding-inline: 0; margin-left: -6px; }
.tour.ok { color: var(--ok); }
.tour.warn { color: var(--warn); }
.tour.danger { color: var(--danger-text); }
.tour[aria-disabled="true"] { cursor: default; }
.target-id { display: flex; align-items: center; gap: 3px; }
.skipped { color: var(--warn); }
.target-type { overflow: hidden; text-overflow: ellipsis; color: var(--text-muted); font-size: 11px; }
.assignment-controls, .assignment-auto { display: flex; align-items: center; gap: 5px; }
.assignment-controls { margin-left: auto; --ui-control-height: 24px; font-size: 11px; }
.assignment-controls :deep(.ui-segmented button) { padding-inline: 6px; }
@container config (max-width: 350px) {
  .config-title .target-type { display: none; }
}
.config-scroll { flex: 1; overflow-y: auto; padding: 5px 16px 16px; }
.config-scroll > * { max-width: 560px; margin-inline: auto; }
.exposure-offset { display: grid; grid-template-columns: 1fr minmax(84px, 112px) auto; align-items: center;
  gap: 6px; padding-block: 9px; border-bottom: 1px solid var(--border); }
.exposure-offset .warning { grid-column: 1 / -1; }
.recovery { justify-content: flex-end; padding-top: 8px; }
.kernels { width: 100%; }
.kernels :deep(button) { flex: 1; }
.info { color: var(--text-muted); }
.info > :first-child { margin-right: auto; }
.details { border: 0; margin: 0; padding: 9px 0; min-width: 0; display: grid; gap: 6px; }
.empty { color: var(--text-muted); text-align: center; padding: 2rem; }
.warning { color: var(--warn); }
@container scene (width < 540px) {
  .target-actions :deep(.button-label) { display: none; }
}
@container scene (aspect-ratio >= 4/3) {
  .stage { grid-row: 1 / -1; width: min(100%, var(--frame-height) * var(--frame-ratio) + 2 * var(--gutter)); }
  .roster { grid-column: 2; grid-row: 1 / -1; width: 160px; padding-inline: 8px;
    background: var(--bg-app); border-left: 1px solid var(--border-strong); }
  .target-actions { height: auto; flex-wrap: wrap; gap: 4px; padding-block: 8px; }
  .auto-order { order: 1; width: 100%; justify-content: space-between; }
  .target-actions strong { font-size: 13px; }
  .target-actions :deep(.button-label) { display: none; }
  .target-actions .ui-button { padding-inline: 0; width: var(--ui-control-height); flex: none; }
  .targets { grid-auto-flow: row; grid-auto-columns: minmax(0, 1fr); min-height: 0; }
}
@media (max-width: 820px) {
  .desk { display: block; container-type: normal; height: auto; }
  .scene { container-type: normal; display: block; }
  .stage, .roster { width: 100%; }
  .targets { max-height: calc(2 * var(--tile-height) + 6px); }
  .config { display: block; border: 0; border-top: 1px solid var(--border-strong); }
}
</style>
