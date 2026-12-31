<!-- -------------------------------------------------
Copyright (c) 2025 Yuxuan Zhang, dev@z-yx.cc
This source code is licensed under the MIT license.
You may find the full license in project root directory.
--------------------------------------------------- -->
<!--
  Auto-vergence — a thin client over the `disparity-scope` session (renders
  frames, overlays telemetry, drives tuning/target via state/commands; no core /
  camera / calibration access). Behavior spec: docs/spec/application/disparity-scope.md.
-->
<script setup lang="ts">
import UiButton from "@src/ui/UiButton.vue";
import UiNumberField from "@src/ui/UiNumberField.vue";
import UiPanel from "@src/ui/UiPanel.vue";
import UiRow from "@src/ui/UiRow.vue";
import UiSegmented from "@src/ui/UiSegmented.vue";
import UiToggle from "@src/ui/UiToggle.vue";
import "@src/ui/native-controls.css";
import { computed, ref, watch } from "vue";
import type { Point2d, Size } from "core/Geometry";
import { ROLE, THEME } from "@lib/camera-config";
import { useMirrorVoltRange, useOutputOff } from "@src/components/controller-session";
import { useSession, usePipeView } from "@lib/orchestrator/client";
import { nodeId } from "@lib/orchestrator/graph-contract";
import { degrees, clamp } from "@lib/util";
import { logScale } from "@lib/conversion";
import { distanceToVerge, vergeToVergence } from "@lib/stereo";
import { refusalOf } from "@lib/mirror-refusal";
import { triggerWaiting } from "@lib/trigger-sync";
import { isHalt } from "@lib/motion-status";
import { GAINS, type Gains } from "@lib/vergence/tuning";
import {
  disparity,
  DEFAULT_TUNING,
  VERGE_MIN_DISTANCE_MM,
  SHIFT_LIMIT_DEG,
  VSHIFT_LIMIT_DEG,
  type Tuning,
} from "./contract";
// Core-free display math (NOT ./vergence — that module runtime-imports
// core/Vision, which the renderer must never pull).
import { foveaFootprintOnWide } from "@lib/vergence/display-geometry";
import Recording from "@src/record";
import Capture from "@src/capture";
import StreamView from "@src/components/StreamView.vue";
import "@src/layouts/camera-row.css";
import MirrorPad from "@src/components/MirrorPad.vue";
import PosPad from "@src/components/PosPad.vue";
import { waitingForCameras } from "@src/components/not-ready";
import MotionStatusTag from "@src/components/MotionStatusTag.vue";
import StateGlyph from "@src/components/StateGlyph.vue";
import { sessionDown } from "@src/components/crash-bar";
import UiIcon from "@src/ui/UiIcon.vue";
import { lockMark, repeatingMark, type LockMark } from "@src/components/vergence-lock";
import InlineSelect from "@src/components/InlineSelect.vue";
import Drawer from "@src/components/Drawer.vue";
import ClaimBadge from "@src/components/ClaimBadge.vue";
import { claimsOn } from "@src/composables/claims";
import RangeSlider from "@src/ui/RangeSlider.vue";
import { useCenterView } from "@src/composables/center-view";
import { useLocalEcho, usePatched, withinPixel } from "@src/composables/liveInput";
import type { TrackerType } from "./contract";

const session = useSession(disparity, "disparity-scope");
const { state, telemetry } = session;
// Title-bar RecordButton + camera-icon Capture toggle — the shared facades
// (per-window singletons, disposed on unmount). See docs/spec/application/disparity-scope.md §capture.
new Recording(session, "disparity-scope");
new Capture(session, "disparity-scope");

// L/C/R main views source their per-camera `undistort` pipes DIRECTLY (off the
// scope kernel, so a busy kernel can't cap their fps). C binds `undistort` (not
// `convert`) so its overlays share the undistorted-wide space they draw in.
const frameL = usePipeView(() =>
  state.serials?.L ? nodeId.undistort(state.serials.L) : null,
);
const frameC = usePipeView(() =>
  state.serials?.C ? nodeId.undistort(state.serials.C) : null,
);
const frameR = usePipeView(() =>
  state.serials?.R ? nodeId.undistort(state.serials.R) : null,
);
const slicedFrame = usePipeView(() =>
  state.view === "sliced" && state.serials?.C ? nodeId.slice(state.serials.C, "scope-tile") : null,
);
const { picture: center, options: VIEW_OPTIONS } = useCenterView(() => state.view, {
  sliced: () => ({ feed: slicedFrame.value }),
  left: () => frameL.value,
  right: () => frameR.value,
  disparity: nodeId.stereo("scope"),
});

const voltRange = useMirrorVoltRange();

// Object-tracker engine choices — bound to `state.tracker_type`; the session
// hot-swaps on the fly and pins this back on a degraded swap (spec §tracker).
const TRACKER_OPTIONS: readonly { value: TrackerType; label: string; title: string }[] = [
  {
    value: "hybrid",
    label: "Hybrid",
    title: "NCC + re-detect. Locks mono needles / low-texture; re-acquires after occlusion.",
  },
  {
    value: "kcf",
    label: "KCF",
    title: "On gray. Classic correlation filter; fast, but silent-forever once lost.",
  },
];

const drawer_height = ref(0);
const stroke = computed(() => Math.max(telemetry.size.width, telemetry.size.height, 1) * 0.003);

// Per-eye pose markers = the fovea FOOTPRINT (size / zoom), not the full wide
// frame — routed through the resolved `match_zoom` so Auto frames the measured
// footprint (spec §magnification).
const foveaFootprint = computed(() =>
  foveaFootprintOnWide(telemetry.size, match_zoom.value),
);

const tuned = (key: keyof Tuning) => usePatched(() => state.tuning[key], (value) => session.patch({ [`tuning.${key}`]: value }));
const gains = Object.fromEntries(GAINS.map(({ key }) => [key, tuned(key)])) as Record<keyof Gains, ReturnType<typeof tuned>>;
const timeout = tuned("timeout");

const timeoutScale = logScale(100, 10000, { infinityAt: 0, round: true });
// Ratio 0 (hard left) is the -1 "auto-vergence disabled" sentinel — the log
// scale proper starts one step in. Ratio 1 stays the 0 = ∞ sentinel (forever).
const timeout_ratio = computed<number>({
  get: () =>
    timeout.value < 0 ? 0 : Math.max(timeoutScale.toRatio(timeout.value), 0.001),
  set: (r) => (timeout.value = r <= 0 ? -1 : timeoutScale.fromRatio(r)),
});
const timeout_disabled = computed(() => timeout.value < 0);
const timeout_ms = computed(() => (timeout.value > 0 ? timeout.value : Infinity));
const scale_ratio = tuned("scale");
// The per-triple zoom override (>0), or null — the middle resolution tier.
const triple_override = computed(() =>
  telemetry.zoom_override != null && telemetry.zoom_override > 0
    ? telemetry.zoom_override
    : null,
);
// The magnification actually driving the match, mirroring the session's
// `matchZoom()` under the resolution order (spec §magnification) — keeps the readouts honest.
const match_zoom = computed(() =>
  state.zoom > 0
    ? state.zoom
    : (triple_override.value ?? telemetry.match_magnification ?? 1),
);
// Auto-mode readout (zoom 0 only): the resolved magnification + its source —
// "(triple override)", plain "Auto N×", or "(no cal)" when it degenerates to 1×.
const auto_hint = computed(() => {
  const z = `Auto ${match_zoom.value.toFixed(1)}×`;
  if (triple_override.value !== null) return `${z} (triple override)`;
  return telemetry.match_magnification !== null ? z : `${z} (no cal)`;
});
const min_score = tuned("min_score");
const expand_x = tuned("expand_x");
const expand_y = tuned("expand_y");
const resetTuned = (keys: readonly (keyof Tuning)[]) =>
  session.patch(Object.fromEntries(keys.map((key) => [`tuning.${key}`, DEFAULT_TUNING[key]])));
const PARAMS = ["scale", "min_score", "expand_x", "expand_y", "timeout"] as const;
/** Why a reset of all `keys` is off. */
const claimOn = (keys: readonly (keyof Tuning)[]) => claimsOn(session, keys.map((key) => `tuning.${key}`))?.title;
const paramsClaim = computed(() => claimOn(PARAMS));
const gainsClaim = computed(() => claimOn(GAINS.map(({ key }) => key)));

// --- vergence PID debug/manual-nudge sliders --------------------------------
type Dof = "verge" | "panX" | "panY" | "v_shift";
function radians(deg: number) {
  return (deg * Math.PI) / 180;
}
const shiftLimit = radians(SHIFT_LIMIT_DEG);
const vShiftLimit = radians(VSHIFT_LIMIT_DEG);
const vergeLimits = computed<[number, number]>(() => [
  0,
  distanceToVerge(VERGE_MIN_DISTANCE_MM, state.baseline),
]);
// Two-way sliders (manual vergence override): a write freezes auto-vergence
// corrections server-side (the tracker keeps following) and actuates immediately.
const pidRef = (dof: Dof) => useLocalEcho(
  () => telemetry.pids[dof],
  (value) => session.call("setPid", { dof, value }),
  { same: (a, b) => Math.abs(a - b) < 1e-6, settleMs: 1000 },
);
const pidVerge = pidRef("verge");
const commandedVergence = computed(() => degrees(vergeToVergence(pidVerge.value)));
const VERGE_TITLE = "Convergence control, the square root of baseline over distance (no unit; 0 is parallel), and the angle between the mirrors that it commands";
const pidPanX = pidRef("panX");
const pidPanY = pidRef("panY");
const pidVshift = pidRef("v_shift");
const resetVergence = () => session.call("reset_vergence", undefined);
// Takeover cue: the four sliders shift to the accent while manual
// control holds the loop ("held" latch / Timeout hard-left), restoring one
// visual identity per state — color only, no reflow, no transition.
const vergenceHeld = computed(
  () =>
    // Prefix match: the held/auto-off states carry a " · following" suffix
    // while a live tracker keeps steering the aim (spec §freeze-window).
    telemetry.status.startsWith("held") ||
    telemetry.status.startsWith("auto off"),
);
const vergenceSliderColor = computed(() =>
  vergenceHeld.value ? "var(--accent-bright)" : "currentColor",
);

// Pause/play (spec §freeze-window): pause latches the manual hold — the
// slider-write takeover without a value change — and play clears it. The
// Timeout slider's "disabled" sentinel outranks it, so the button goes inert
// there instead of pretending a resume it can't deliver.
const pauseTitle = computed(() => {
  if (timeout_disabled.value)
    return "Auto-vergence is disabled by the Timeout slider (hard left) — move it right to re-enable";
  return telemetry.vergence_paused
    ? "Resume auto-vergence"
    : "Pause auto-vergence corrections — a following tracker keeps steering the aim";
});
const togglePause = () =>
  session.call("pauseVergence", !telemetry.vergence_paused);

// Whole-object replace — a nested `state.kernel.w = v` reaches
// neither server nor render.
const kernel_w = computed<number>({
  get: () => state.kernel.w,
  set: (v) => (state.kernel = { ...state.kernel, w: v }),
});
const kernel_h = computed<number>({
  get: () => state.kernel.h,
  set: (v) => (state.kernel = { ...state.kernel, h: v }),
});

// --- trigger-sync capture (spec §trigger-sync) ------------------------------
// `state.trigger_sync` is USER INTENT — a plain state binding (the `view` /
// `tracker_type` pattern; the server never refuses the write). Engagement is
// the session's: `telemetry.trigger` is non-null exactly while engaged, and
// `trigger_blocked` names why it's still waiting.
// Segmented control (the Tracker Type idiom) over the boolean state key —
// UiSegmented chooses among strings, so a computed proxy maps it.
const CAPTURE_OPTIONS: readonly { value: "freerun" | "trigger"; label: string; title: string }[] = [
  {
    value: "freerun",
    label: "Free-run",
    title: "Each camera streams independently at its configured Frame Rate.",
  },
  {
    value: "trigger",
    label: "Trigger sync",
    title:
      "Every measurement becomes a true stereo pair at a uniform rate, paced " +
      "by the fovea pair's exposure budget. The paired rate is usually lower " +
      "than free-run, and the per-camera Frame Rate setting no longer " +
      "applies — shorten the pair's exposure to raise it.",
  },
];
const captureMode = computed<"freerun" | "trigger">({
  get: () => (state.trigger_sync ? "trigger" : "freerun"),
  set: (v) => (state.trigger_sync = v === "trigger"),
});
// Intent ≠ effect while waiting: the ACTIVE option tints warn; the status line
// stays compact — the blocked DETAIL is its title.
const capturePending = computed(
  () => state.trigger_sync && telemetry.trigger === null,
);
const captureStatus = computed<{ text: string; tone: string; title?: string }>(
  () => {
    if (!state.trigger_sync) return { text: "free-run", tone: "muted" };
    const t = telemetry.trigger;
    if (t) {
      const title = `${t.frames} frames, ${t.rejects} rejects, ${t.timeouts} timeouts`;
      // hz null = the ≥1 s measurement window hasn't matured yet.
      return t.hz === null
        ? { text: "engaged · measuring…", tone: "", title }
        : {
            text: `≈ ${t.hz.toFixed(1)} Hz · pulse ${t.pulseMs.toFixed(1)} ms`,
            tone: "",
            title,
          };
    }
    return triggerWaiting(telemetry.trigger_blocked);
  },
);

// Synthesize down/move/up phases from StreamView's plain (un-phased) mouse stream.
let wasDown = false;
let lastP: Point2d = { x: 0, y: 0 };
const target = useLocalEcho<Point2d>(
  () => telemetry.aim,
  (p) => session.call("pointer", { p, buttons: 1, phase: wasDown ? "move" : "down" }),
  { same: withinPixel, settleMs: 100 },
);
function onCursor(c: (Point2d & Size & { buttons: number }) | null): void {
  const down = c !== null && (c.buttons & 1) !== 0;
  if (c) lastP = { x: c.x, y: c.y };
  if (down) {
    target.value = lastP;
  } else if (!down && wasDown) {
    session.call("pointer", { p: lastP, buttons: 0, phase: "up" });
  }
  wasDown = down;
}

/** The status slot: a fault first, else the vergence lock (values in `vergence-lock.ts`). */
const mark = computed(() => telemetry.fault ?? (sessionDown.value ? null : lockMark(telemetry.vergence_lock)));
const repeating = computed(() => telemetry.fault || sessionDown.value ? null : repeatingMark(telemetry.vergence_lock, telemetry.vergence_repeating));
const markIcon = computed(() => telemetry.fault || !mark.value ? undefined : (mark.value as LockMark).icon);
const halted = computed(() => (isHalt(telemetry.fault) ? telemetry.fault : null));
const outputOff = useOutputOff();
/** The pad itself says that the output is off. */
const overEye = (eye: "L" | "R") => halted.value ? outputOff.value ? null : halted.value : refusalOf(telemetry.fault, eye) && telemetry.fault;
const depthText = computed(() => telemetry.realized_distance === Infinity ? "\u221E" : telemetry.realized_distance.toFixed(2));
const statusText = computed(() => telemetry.fault ? halted.value ? halted.value.text : `${telemetry.status} — ${telemetry.fault.text}` : telemetry.status);
</script>

<template>
  <div
    class="camera-row cameras"
    :style="{ '--drawer': drawer_height + 'px' }"
  >
    <div class="view">
      <StreamView class="stream" :title="ROLE.L" :feed="frameL" :theme="THEME.L">
        <template #title><MotionStatusTag :status="overEye('L')" /></template>
      </StreamView>
      <MirrorPad :refused="refusalOf(telemetry.fault, 'L')" :short="telemetry.short.L" :waiting="waitingForCameras(telemetry)">
        <PosPad class="ui-controls native-controls" :pos="telemetry.ready ? telemetry.volt.L : null" :lim="voltRange" :color="THEME.L" aria-label="Left mirror position" />
      </MirrorPad>
    </div>
    <div class="view">
      <StreamView class="stream" v-bind="center" :theme="THEME.C">
        <template #title>
          <InlineSelect v-model="state.view">
            <option v-for="o in VIEW_OPTIONS" :key="o.value" :value="o.value" :title="o.title">{{ o.label }}</option>
          </InlineSelect>
        </template>
      </StreamView>
      <StreamView class="stream" :title="ROLE.C" :feed="frameC" :theme="THEME.C" @mouse="onCursor">
        <template v-if="telemetry.ready">
          <!-- Target center. -->
          <circle :cx="target.x" :cy="target.y" :r="stroke * 3" :fill="THEME.C" />
          <!-- Per-eye projected pose (fovea footprint = wide size / zoom). -->
          <rect
            :x="telemetry.L_PX.x - foveaFootprint.width / 2"
            :y="telemetry.L_PX.y - foveaFootprint.height / 2"
            :width="foveaFootprint.width"
            :height="foveaFootprint.height"
            :stroke="THEME.L"
            fill="none"
            :stroke-width="stroke"
          />
          <rect
            :x="telemetry.R_PX.x - foveaFootprint.width / 2"
            :y="telemetry.R_PX.y - foveaFootprint.height / 2"
            :width="foveaFootprint.width"
            :height="foveaFootprint.height"
            :stroke="THEME.R"
            fill="none"
            :stroke-width="stroke"
          />
          <!-- Tracker bounding box. -->
          <rect
            v-if="telemetry.tracker_bbox"
            :x="telemetry.tracker_bbox.x"
            :y="telemetry.tracker_bbox.y"
            :width="telemetry.tracker_bbox.width"
            :height="telemetry.tracker_bbox.height"
            stroke="#0f0"
            :stroke-width="stroke"
            fill="none"
          />
        </template>
      </StreamView>
      <div class="report">
        <span class="number" title="Vergence"><span class="name">Vergence</span><span class="value">{{ degrees(telemetry.vergence).toFixed(2) }}&deg;</span></span>
        <span class="number" title="Depth"><span class="name">Depth</span><span class="value depth">{{ depthText }} <span class="text-unit">m</span></span></span>
        <div class="state">
          <StateGlyph :class="{ hidden: !repeating }" :state="repeating?.state ?? 'idle'" icon="two-peaks" :title="repeating?.title" />
          <!-- Drags ride the tracker override (spec §drag); this badge mirrors
               the propagated flag, NOT the programmatic-only PID slot. -->
          <span class="override" :class="{ hidden: !telemetry.overridden }"
            title="Target pinned by pointer drag (tracker override; both eyes follow the cursor ray in parallel, vergence at infinity)"
            ><UiIcon name="pin" :size="14" /></span>
          <!-- A halt stands in the title row of both eyes. -->
          <StateGlyph :class="{ hidden: !mark || halted }" :state="mark?.state ?? 'warning'" :icon="markIcon" :title="mark?.title" />
          <span class="status" :class="{ fault: telemetry.fault?.state === 'fault', hidden: halted }" :title="[statusText, mark?.title].filter(Boolean).join('\n')">{{ statusText }}</span>
        </div>
      </div>
      <!-- The Debugger sub-window toggle lives in the title bar (AppMeta.debugWindow). -->
    </div>
    <div class="view">
      <StreamView class="stream" :title="ROLE.R" :feed="frameR" :theme="THEME.R">
        <template #title><MotionStatusTag :status="overEye('R')" /></template>
      </StreamView>
      <MirrorPad :refused="refusalOf(telemetry.fault, 'R')" :short="telemetry.short.R" :waiting="waitingForCameras(telemetry)">
        <PosPad class="ui-controls native-controls" :pos="telemetry.ready ? telemetry.volt.R : null" :lim="voltRange" :color="THEME.R" aria-label="Right mirror position" />
      </MirrorPad>
    </div>
  </div>

  <Drawer v-model="drawer_height">
    <UiPanel title="Parameters">
      <template #head>
        <UiButton class="actions" variant="quiet" icon="reset" :title="paramsClaim ?? 'Reset to defaults'" aria-label="Reset the parameters" :disabled="!!paramsClaim" @click="resetTuned(PARAMS)" />
      </template>
      <ClaimBadge slider v-slot="{ claimed }" :session :paths="['tuning.scale']">
        <RangeSlider
          v-model="scale_ratio" :disabled="claimed"
          :min="0"
          :max="1"
          :neutral="DEFAULT_TUNING.scale"
          :step="0.01"
        >
          <span>Scale</span>
          <span>{{ (1 + (match_zoom - 1) * clamp(scale_ratio, [0, 1])).toFixed(2) }}</span>
        </RangeSlider>
      </ClaimBadge>
      <ClaimBadge slider v-slot="{ claimed }" :session :paths="['tuning.min_score']">
        <RangeSlider v-model="min_score" :disabled="claimed" :min="0" :max="1" :neutral="DEFAULT_TUNING.min_score" :step="0.01">
          <span>Min Score</span>
          <span>{{ min_score.toFixed(2) }}</span>
        </RangeSlider>
      </ClaimBadge>
      <ClaimBadge slider v-slot="{ claimed }" :session :paths="['tuning.timeout']">
        <RangeSlider
          v-model="timeout_ratio" :disabled="claimed"
          :min="0"
          :max="1"
          :neutral="timeoutScale.toRatio(DEFAULT_TUNING.timeout)"
          :step="0.01"
          title="Convergence window after the last activity. Hard left disables auto-vergence corrections — a running tracker keeps the foveas following its target; hard right never times out."
        >
          <span>Timeout</span>
          <span>
            <!-- Tinted: the hard-left knob sits ~0 px from the
                 ~100 ms position, so the label is the disambiguator. -->
            <template v-if="timeout_disabled"
              ><span :style="{ color: 'var(--warn)' }">disabled</span></template
            >
            <template v-else-if="timeout_ms !== Infinity">{{ timeout_ms }} <span class="text-unit">ms</span></template>
            <template v-else> &#x221E; </template>
          </span>
        </RangeSlider>
      </ClaimBadge>
      <ClaimBadge slider v-slot="{ claimed }" :session :paths="['tuning.expand_x']">
        <RangeSlider v-model="expand_x" :disabled="claimed" :min="1.0" :max="4.0" :neutral="DEFAULT_TUNING.expand_x" :step="0.1">
          <span>Expand X</span>
          <span>{{ (expand_x * 100).toFixed(1) }}%</span>
        </RangeSlider>
      </ClaimBadge>
      <ClaimBadge slider v-slot="{ claimed }" :session :paths="['tuning.expand_y']">
        <RangeSlider v-model="expand_y" :disabled="claimed" :min="1.0" :max="4.0" :neutral="DEFAULT_TUNING.expand_y" :step="0.1">
          <span>Expand Y</span>
          <span>{{ (expand_y * 100).toFixed(1) }}%</span>
        </RangeSlider>
      </ClaimBadge>
    </UiPanel>
    <UiPanel title="Display">
      <UiRow
        label="Zoom Ratio"
        :title="
          state.zoom > 0
            ? 'Explicit zoom drives both the sliced-view crop and the ' +
              'template-match magnification (takes priority over ' +
              'the per-triple override and the measured value)'
            : triple_override !== null
              ? `Auto — using this triple's stored zoom override ` +
                `(${triple_override.toFixed(2)}x); set a value here to override it`
              : telemetry.match_magnification !== null
                ? `Auto — using the calibration-measured magnification ` +
                  `(${telemetry.match_magnification.toFixed(2)}x); set a value to override`
                : 'Auto — no override or calibrated magnification available (falls back to 1); set a value'
        "
      >
        <!-- Auto hint expands to the LEFT; the input stays anchored so
             toggling zoom 0↔value never reflows a neighbor. -->
        <template #default>
          <span
            v-if="state.zoom === 0"
            class="auto-hint"
            :class="{
              uncal: triple_override === null && telemetry.match_magnification === null,
            }"
            >{{ auto_hint }}</span
          >
          <UiNumberField v-model="state.zoom" label="Zoom, 0 is auto" :min="0" :max="100" :step="0.1" :digits="2" />
        </template>
      </UiRow>
      <UiRow label="Capture Mode" />
      <!-- The choice stays enabled: the session decides when it takes effect. -->
      <UiSegmented
        v-model="captureMode"
        :options="CAPTURE_OPTIONS"
        wide
        :pending="capturePending"
        label="Capture mode"
      />
      <UiRow label="Status" :inline="captureStatus.tone !== 'muted'">
        <template #value><span :class="captureStatus.tone" :title="captureStatus.title">{{ captureStatus.text }}</span></template>
      </UiRow>
    </UiPanel>
    <UiPanel title="Gains" hint="Share of the measured error taken per step">
      <template #head>
        <UiButton class="actions" variant="quiet" icon="reset" :title="gainsClaim ?? 'Reset to defaults'" aria-label="Reset the gains" :disabled="!!gainsClaim" @click="resetTuned(GAINS.map(({ key }) => key))" />
      </template>
      <ClaimBadge slider v-for="g in GAINS" :key="g.key" v-slot="{ claimed }" :session :paths="[`tuning.${g.key}`]">
        <RangeSlider
          :disabled="claimed"
          :model-value="gains[g.key].value"
          @update:model-value="gains[g.key].value = $event"
          :title="g.title"
          :min="g.range[0]"
          :max="g.range[1]"
          :neutral="DEFAULT_TUNING[g.key]"
          :step="g.step"
        >
          <span>{{ g.label }}</span>
          <span>{{ gains[g.key].value.toFixed(2) }}</span>
        </RangeSlider>
      </ClaimBadge>
    </UiPanel>
    <UiPanel
      title="Vergence Angles"
      hint="Live loop readout — dragging a slider takes over: auto-vergence corrections freeze and the dragged value applies. A running tracker stays on and the foveas keep following it through your manual values. Drag on the view or toggle the tracker off and on to hand control back."
    >
      <template #head>
        <span class="actions">
          <UiButton
            variant="quiet" :icon="telemetry.vergence_paused ? 'play' : 'pause'"
            :disabled="timeout_disabled"
            :title="pauseTitle"
            :aria-label="telemetry.vergence_paused ? 'Resume auto-vergence' : 'Pause auto-vergence'"
            @click="togglePause"
          />
          <UiButton
            variant="quiet" icon="reset" aria-label="Reset the vergence"
            title="Zero the loop state — auto re-converges; under a manual hold this zeroes your corrections (a following tracker keeps the aim; otherwise the eyes re-aim at the last target)"
            @click="resetVergence"
          />
        </span>
      </template>
      <RangeSlider v-model="pidVerge" :title="VERGE_TITLE" :min="vergeLimits[0]" :max="vergeLimits[1]" :neutral="0" :step="0.01" :color="vergenceSliderColor">
        <span>Verge</span>
        <span>{{ pidVerge.toFixed(3) }} &middot; {{ commandedVergence.toFixed(2) }}&deg;</span>
      </RangeSlider>
      <RangeSlider v-model="pidPanX" :min="-shiftLimit" :max="shiftLimit" :neutral="0" :step="0.01" :color="vergenceSliderColor">
        <span>Pan X</span>
        <span>{{ degrees(pidPanX).toFixed(2) }}&deg;</span>
      </RangeSlider>
      <RangeSlider v-model="pidPanY" :min="-shiftLimit" :max="shiftLimit" :neutral="0" :step="0.01" :color="vergenceSliderColor">
        <span>Pan Y</span>
        <span>{{ degrees(pidPanY).toFixed(2) }}&deg;</span>
      </RangeSlider>
      <RangeSlider v-model="pidVshift" :min="-vShiftLimit" :max="vShiftLimit" :neutral="0" :step="0.01" :color="vergenceSliderColor">
        <span>V-Shift</span>
        <span>{{ degrees(pidVshift).toFixed(2) }}&deg;</span>
      </RangeSlider>
    </UiPanel>
    <!-- On the lines of the sliders beside it. -->
    <UiPanel title="Loop">
      <template #head><span class="loop-status" :class="{ fault: telemetry.fault?.state === 'fault' }" :title="[statusText, mark?.title].filter(Boolean).join('\n')"><StateGlyph :class="{ hidden: !mark }" :state="mark?.state ?? 'warning'" :icon="markIcon"
          :title="mark?.title" /><StateGlyph :class="{ hidden: !repeating }" :state="repeating?.state ?? 'idle'"
          icon="two-peaks" :title="repeating?.title" />{{ statusText }}</span></template>
      <UiRow aligned label="Angle (cmd)" :title="`Angle between the mirrors that Verge ${pidVerge.toFixed(4)} commands; Vergence under the picture is the modelled one`"><template #value>{{ commandedVergence.toFixed(3) }}&deg;</template></UiRow>
      <UiRow aligned label="Pan X"><template #value>{{ degrees(pidPanX).toFixed(3) }}&deg;</template></UiRow>
      <UiRow aligned label="Pan Y"><template #value>{{ degrees(pidPanY).toFixed(3) }}&deg;</template></UiRow>
      <UiRow aligned label="V-Shift"><template #value>{{ degrees(pidVshift).toFixed(3) }}&deg;</template></UiRow>
      <UiRow aligned label="Dist. (cmd)" title="The distance the commanded angle converges at">
        <template #value>{{ telemetry.commanded_distance !== Infinity ? `${(telemetry.commanded_distance / 1000).toFixed(3)} m` : "∞" }}</template>
      </UiRow>
    </UiPanel>
    <UiPanel title="Tracker">
      <template #head>
        <UiToggle class="actions" v-model="state.tracker_enabled" label="Tracker" :title="state.tracker_enabled ? 'Disable tracker' : 'Enable tracker'" />
      </template>
      <!-- Tracker engine — swaps on the fly; always shows the ACTIVE engine (spec §tracker). -->
      <UiRow label="Type"><UiSegmented v-model="state.tracker_type" :options="TRACKER_OPTIONS" label="Tracker type" /></UiRow>
      <UiRow label="Kernel" inline>
        <UiNumberField v-model="kernel_w" label="Kernel width" bounded :min="8" :max="4096" :step="1" :digits="0" />
        <span>&times;</span>
        <UiNumberField v-model="kernel_h" label="Kernel height" bounded :min="8" :max="4096" :step="1" :digits="0" />
      </UiRow>
      <UiRow label="Status">
        <template #value>
          <!-- "lost" = the auto-follow gate hit the lost-latch (spec §tracker);
             re-enable or drag to re-arm. -->
        <span v-if="telemetry.tracker_fault" class="tracker-fault" :title="`${telemetry.tracker_fault}\nThe target follows the pointer only`">
          <StateGlyph state="fault" /> not running
        </span>
        <span v-else>{{
          telemetry.tracker_bbox
            ? "tracking"
            : state.tracker_enabled
              ? telemetry.tracker_lost
                ? "lost"
                : "armed"
              : "off"
        }}</span>
        </template>
      </UiRow>
    </UiPanel>
  </Drawer>
</template>

<style scoped>
.cameras {
  --pad-column: calc(2 * var(--sp-8) + var(--h-caption));
  --picture-column: calc(2 * var(--sp-8) + 2 * var(--h-caption) + var(--sp-4) + var(--h-caption) + var(--sp-12)); /* the closed drawer's handle is 12 px higher than the margin */
}
/* Under the pictures: the numbers, then the state of the loop. */
.report {
  container: report / inline-size;
  display: flex;
  block-size: var(--h-caption);
  align-items: center;
  column-gap: var(--sp-12);
  inline-size: 100%;
  margin-block-start: var(--sp-4);
  color: var(--text-muted);
  font-size: var(--fs-label);
  white-space: nowrap;
  user-select: none;
}
.number { flex: none; display: flex; align-items: baseline; gap: var(--sp-4); }
/* The place after the number, not before it, takes its change of length. */
.value { color: var(--text); font-size: var(--fs-body); font-variant-numeric: tabular-nums; min-inline-size: 7ch; }
.depth { min-inline-size: 8ch; }
/* The units tell the two numbers apart. */
@container report (inline-size < 320px) { .name { display: none; } }
@container report (inline-size < 200px) { .value { min-inline-size: 0; } }
.state { flex: 1; min-inline-size: 0; display: flex; align-items: center; justify-content: flex-end; gap: var(--sp-4); }
.status { min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; }
.override { display: grid; color: var(--warn); }
.actions { display: flex; gap: var(--sp-2); margin-inline-start: auto; }
.auto-hint { color: var(--text-muted); font-size: var(--fs-label); white-space: nowrap; }
.loop-status { min-inline-size: 0; margin-inline-start: auto; overflow: hidden; color: var(--text-muted); font-size: var(--fs-label); text-overflow: ellipsis; white-space: nowrap; }
.loop-status :deep(.state-glyph) { margin-inline-end: var(--sp-4); vertical-align: middle; }
.hidden { visibility: hidden; }
/* Its marks stand before the text, which keeps the picture's edge. */
.state > .hidden { display: none; }
.muted { color: var(--text-muted); }
/* No calibrated magnification: the zoom falls back to 1. */
.warn, .uncal { color: var(--warn); }
.fault, .tracker-fault, .status.fault { color: var(--danger-text); }
</style>
