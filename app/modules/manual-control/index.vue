<!-- -------------------------------------------------
Copyright (c) 2025 Yuxuan Zhang, dev@z-yx.cc
This source code is licensed under the MIT license.
You may find the full license in project root directory.
--------------------------------------------------- -->
<!--
  Manual-control — a thin client over the `manual-control` session (renders
  frames, overlays telemetry, drives state, steers via commands; no core /
  camera / calibration access). Set-points + the remote-canvas checker overlay
  stay 100% renderer-local. Behavior spec: docs/spec/application/manual-control.md.
-->
<script setup lang="ts">
import { useMirrorVoltRange, useOutputOff } from "@src/components/controller-session";
import { computed, ref, shallowRef, useTemplateRef, watch } from "vue";
import type { Point2d, Rect } from "core/Geometry";
import type { Pos } from "@lib/eyes";
import { isHalt } from "@lib/motion-status";
import { ROLE, THEME } from "@lib/camera-config";
import { useSession, usePipeView } from "@lib/orchestrator/client";
import { nodeId } from "@lib/orchestrator/graph-contract";
import { isEmpty, radians } from "@lib/util";
import Capture from "@src/capture";
import Recording from "@src/record";
import { manualControl } from "./contract";
import { sliceRect } from "./slice";
import { useSetpointVolts } from "./setpoint-volts";
import InlineSelect from "@src/components/InlineSelect.vue";
import StreamView from "@src/components/StreamView.vue";
import "@src/layouts/camera-row.css";
import "@src/ui/native-controls.css";
import MirrorPad from "@src/components/MirrorPad.vue";
import { waitingForCameras } from "@src/components/not-ready";
import PosPad from "@src/components/PosPad.vue";
import StateGlyph from "@src/components/StateGlyph.vue";
import MotionStatusTag from "@src/components/MotionStatusTag.vue";
import TriggerLine from "@src/components/TriggerLine.vue";
import PairMarks from "@src/components/PairMarks.vue";
import { triggerStatus } from "@src/components/trigger-status";
import FrameCursor from "@src/components/FrameCursor.vue";
import RemoteCanvasTeleport from "@src/components/RemoteCanvasTeleport.vue";
import RangeSlider from "@src/ui/RangeSlider.vue";
import UiButton from "@src/ui/UiButton.vue";
import UiNumberField from "@src/ui/UiNumberField.vue";
import UiPanel from "@src/ui/UiPanel.vue";
import UiRow from "@src/ui/UiRow.vue";
import UiSegmented from "@src/ui/UiSegmented.vue";
import UiSelect from "@src/ui/UiSelect.vue";
import { useCenterView } from "@src/composables/center-view";
import { useLocalEcho, withinPixel } from "@src/composables/liveInput";
import Drawer from "@src/components/Drawer.vue";
import SetPoints from "@src/set-points";
import SetPointsEditor from "@src/set-points/Editor.vue";
import SetPointsList from "@src/set-points/List.vue";
import Line2D from "@src/components/Line2D.vue";
import { Scale } from "@lib/util/math";
import local from "@lib/local";
import Checker from "@src/graphics/Checker.vue";
import StereoFrameGuide from "@src/graphics/StereoFrameGuide.vue";

const session = useSession(manualControl, "manual-control");
const { state, telemetry } = session;
/** Differential drive range of one mirror axis (V). */
const mirrorRange = useMirrorVoltRange();

// Each main view binds its undistort pipe DIRECTLY (spec §views): C intrinsic
// (raw fallback uncalibrated), L/R homography.
const frameC = usePipeView(() =>
  state.undistortPipe ?? (state.serials?.C ? nodeId.convert(state.serials.C) : null),
);
const frameL = usePipeView(() => (state.serials?.L ? nodeId.undistort(state.serials.L) : null));
const frameR = usePipeView(() => (state.serials?.R ? nodeId.undistort(state.serials.R) : null));

const leftTile = useTemplateRef<InstanceType<typeof StreamView>>("leftTile");
const points = new SetPoints(local("manual-control.set-points", ""));
const drawer_height = ref(0);

// Targeting: mouse drag (pixel) vs. a selected set-point (angle). `target_loc`
// is renderer-local memory of the last drag, re-activated when a set-point
// selection clears (spec §targeting — no server-side tracker to fall back to).
const target_loc = shallowRef<Point2d>({ x: 0, y: 0 });
const cursor = shallowRef<(Rect & { buttons: number }) | null>(null);
const is_drag = computed(() => cursor.value !== null);

const setpoint_select = ref<number | null>(null);
/** Points, or why there are none. */
const listed = computed(() => !Array.isArray(points.output) || points.output.length > 0);
const setpoint_hover = ref<number | null>(null);
const setpoint = computed(() => {
  const { output } = points;
  if (!Array.isArray(output)) return null;
  return setpoint_select.value ?? setpoint_hover.value;
});
const setpoint_item = computed(() => {
  const i = setpoint.value;
  if (isEmpty(i)) return null;
  const [x, y, d, s] = Array.isArray(points.output)
    ? points.output[i]
    : [undefined, undefined, undefined, undefined];
  return { x, y, d, s };
});

function interactOverride(flag: boolean = true) {
  if (flag) setpoint_select.value = null;
}

const target = useLocalEcho<Point2d>(
  () => telemetry.target,
  (value) => session.call("steer", { mode: "pixel", value }),
  { same: withinPixel, settleMs: 100 },
);
const { picture: center, options: VIEW_OPTIONS } = useCenterView(() => state.view, {
  sliced: () => ({ feed: frameC.value, stages: { crop: sliceRect(target.value, telemetry.size, state.zoom) } }),
  left: () => frameL.value,
  right: () => frameR.value,
  disparity: nodeId.stereo("manual"),
});
// Synchronous: a release sends the final position and the null in one go.
watch(cursor, (c) => {
  if (c) {
    target_loc.value = { x: c.x, y: c.y };
    interactOverride();
    target.value = target_loc.value;
  }
}, { flush: "sync" });

// Verge/shift deselect a set-point only if it doesn't already override that axis
// (the global slider shouldn't fight a set-point's own pinned distance/shift).
watch(
  () => state.verge,
  () => interactOverride(!isEmpty(setpoint_item.value?.d)),
);
watch(
  () => state.shift,
  () => interactOverride(!isEmpty(setpoint_item.value?.s)),
);

// Push the resolved target whenever the active set-point changes; reverting
// to the last drag position when the selection clears.
watch(setpoint_item, (item) => {
  if (item) {
    const { x = 0, y = 0, d, s } = item;
    void session.call("steer", {
      mode: "angle",
      value: { x: radians(x), y: radians(y) },
      distance_mm: isEmpty(d) ? undefined : d * 1000,
      shift_deg: isEmpty(s) ? undefined : s,
    });
  } else {
    void session.call("steer", { mode: "pixel", value: target_loc.value });
  }
});

// Volt preview of every set-point (the `Line2D` trace), resolved server-side (needs calibration).
const setpoint_volts = useSetpointVolts(
  () => (telemetry.ready && Array.isArray(points.output) ? points.output : null),
  () => [state.verge, state.shift, telemetry.baseline],
  (queries) => session.call("previewVolts", queries),
);

const distance = computed(() =>
  state.verge <= 0 ? Infinity : telemetry.baseline / Math.pow(state.verge, 2),
);
const plusSign = (v: string) => (v.startsWith("-") ? v : "+" + v);

// --- trigger-sync capture (spec §trigger-sync) ------------------------------
// `state.trigger_sync` is USER INTENT — a plain state binding (the server never
// refuses the write). Engagement is the session's: `telemetry.trigger` is
// non-null exactly while engaged, and `trigger_blocked` names why it waits.
// Segmented control over the boolean, via a tiny computed proxy.
const CAPTURE_OPTIONS: readonly { value: "freerun" | "trigger"; label: string; title: string }[] = [
  {
    value: "freerun",
    label: "Free-run",
    title: "Each camera at its own Frame Rate",
  },
  {
    value: "trigger",
    label: "Trigger sync",
    title:
      "Both foveas exposed together at one rate, which the longer of their exposures sets · the Frame Rate setting does not apply",
  },
];
const REMOTE_OPTIONS = [
  { value: "NONE", label: "No Content" },
  { value: "L+R", label: "L + R" },
  { value: "checker", label: "Checker" },
] as const;
const captureMode = computed<"freerun" | "trigger">({
  get: () => (state.trigger_sync ? "trigger" : "freerun"),
  set: (v) => (state.trigger_sync = v === "trigger"),
});
// Intent ≠ effect while waiting: the ACTIVE option tints warn; the status line
// stays compact — the blocked DETAIL is its title.
const capturePending = computed(
  () => state.trigger_sync && telemetry.trigger === null,
);
const halted = computed(() => (isHalt(telemetry.motion_status) ? telemetry.motion_status : null));
const outputOff = useOutputOff();
/** The pad itself says that the output is off. */
const haltTag = computed(() => outputOff.value ? null : halted.value);
const captureStatus = computed(() => triggerStatus({
  on: state.trigger_sync, trigger: telemetry.trigger, blocked: telemetry.trigger_blocked, refused: telemetry.motion_status,
}));
const stroke = computed(
  () => Math.max(telemetry.size.width, telemetry.size.height, 1) * 0.003,
);

// --- split fovea (per-eye independent steering; spec §split) ----------------
// A PosPad drag pins THAT eye to the dragged volt; release keeps the pin.
function dragEye(side: "l" | "r", p: Pos | null): void {
  if (!p) return; // release: hold the pinned pose (no reunify)
  // Do NOT clear a selected set-point here — that fires the `setpoint_item`
  // watcher's revert `steer`, which reunifies and wipes the pin being set.
  void session.call("splitEye", { side, volt: p });
}
const isSplit = computed(() => telemetry.split.l || telemetry.split.r);
// Wide-view fovea footprint (size / zoom), drawn from the per-eye L_PX/R_PX
// projections so the boxes separate while split (spec §split).
const footprint = computed(() => {
  const z = Math.max(1, state.zoom);
  return { width: telemetry.size.width / z, height: telemetry.size.height / z };
});

// --- capture / recording ----------------------------------------------

const SPLIT_TITLE = "Split: an eye is aimed on its own · a drag on this picture brings both back together";
/** What the pad does; a refusal or a shortfall says more, and is its frame's to tell. */
const padTitle = (side: "L" | "R") => !telemetry.ready || telemetry.refused[side] || telemetry.short[side] ? undefined
  : `Drag to aim the ${ROLE[side]} alone · a drag on ${ROLE.C} brings both back together`;

const capture = new Capture(session, "manual-control");
const recording = new Recording(session, "manual-control");

// --- capture driving (spec §capture) ----------
// The renderer sequences the raster via per-shot `captureShot({ tag })`; the capture
// node holds the resources, the preview window pulls them via `getCapturePreview`.
const capturing = ref(false);
let abort = false;

function openPreview(): void {
  window.foveaBridge.openDebugWindow("manual-control", "capture");
}

async function runOneShot(): Promise<void> {
  if (capturing.value) return;
  capturing.value = true;
  try {
    await capture.capture(); // fresh single-shot (unindexed)
    openPreview();
  } finally {
    capturing.value = false;
  }
}

async function runRaster(): Promise<void> {
  // A second click / Escape aborts an in-progress raster.
  if (capturing.value) {
    abort = true;
    return;
  }
  const { output } = points;
  if (!Array.isArray(output) || output.length === 0) return runOneShot();
  capturing.value = true;
  abort = false;
  try {
    for (let i = 0; i < output.length; i++) {
      if (abort) break;
      const [x, y, d, s] = output[i]!;
      await session.call("steer", {
        mode: "angle",
        value: { x: radians(x), y: radians(y) },
        distance_mm: isEmpty(d) ? undefined : d * 1000,
        shift_deg: isEmpty(s) ? undefined : s,
      });
      await new Promise((r) => setTimeout(r, 250)); // let the mirrors settle
      if (abort) break;
      await capture.capture(i); // tag i → accumulate an indexed resource
    }
    if (abort) await capture.discard();
    else openPreview();
  } finally {
    capturing.value = false;
    abort = false;
  }
}

window.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && capturing.value) abort = true;
});
</script>

<template>
  <div
    class="camera-row cameras"
    :style="{ '--drawer': drawer_height + 'px' }"
  >
    <div class="view">
      <StreamView
        ref="leftTile"
        class="stream"
        :title="ROLE.L"
        :feed="frameL"
        :theme="THEME.L"
      >
        <template #title>
          <MotionStatusTag :status="haltTag" />
          <span v-if="telemetry.split.l && !halted" class="split-tag" :style="{ color: THEME.L }" title="This eye is aimed on its own"><span class="word">independent</span></span>
        </template>
      </StreamView>
      <MirrorPad :refused="telemetry.refused.L" :short="telemetry.short.L" :waiting="waitingForCameras(telemetry)">
        <PosPad
          :pos="telemetry.volt.L"
          :lim="mirrorRange"
          :color="THEME.L"
          aria-label="Left mirror position"
          :title="padTitle('L')"
          :disabled="!telemetry.ready"
          class="ui-controls native-controls"
          @select="(p) => dragEye('l', p)"
        >
          <Line2D
            style="opacity: 0.5"
            :data="setpoint_volts.map((v) => v.l)"
            :focus-color="THEME.L"
            :focus="setpoint_select"
          />
        </PosPad>
      </MirrorPad>
    </div>
    <div class="view">
      <StreamView class="stream" v-bind="center" :theme="THEME.C">
        <template #title>
          <InlineSelect v-model="state.view" label="View of the center tile">
            <option v-for="o in VIEW_OPTIONS" :key="o.value" :value="o.value" :title="o.title">{{ o.label }}</option>
          </InlineSelect>
          <PairMarks :serial="state.serials?.L" :sync="captureStatus" />
        </template>
      </StreamView>
      <StreamView
        class="stream"
        :title="ROLE.C"
        :feed="frameC"
        :theme="THEME.C"
        drags="Drag to aim both foveas"
        v-model="cursor"
      >
        <template #title>
          <span v-if="isSplit" class="split" :title="SPLIT_TITLE"><StateGlyph state="warning" icon="unlink" :title="SPLIT_TITLE" /></span>
        </template>
        <circle
          :cx="target.x"
          :cy="target.y"
          :r="stroke * 3"
          :fill="THEME.C"
        />
        <!-- Per-eye pose footprints, projected from the ACTUAL commanded volts
             (A2P.C∘V2A). When unified both boxes converge on the target; while
             split they separate. Hidden on uncalibrated rigs (no undistort →
             L_PX/R_PX are {0,0}). -->
        <template v-if="state.undistortPipe">
          <rect
            :x="telemetry.L_PX.x - footprint.width / 2"
            :y="telemetry.L_PX.y - footprint.height / 2"
            :width="footprint.width"
            :height="footprint.height"
            :stroke="THEME.L"
            fill="none"
            :stroke-width="stroke"
          />
          <rect
            :x="telemetry.R_PX.x - footprint.width / 2"
            :y="telemetry.R_PX.y - footprint.height / 2"
            :width="footprint.width"
            :height="footprint.height"
            :stroke="THEME.R"
            fill="none"
            :stroke-width="stroke"
          />
        </template>
        <FrameCursor
          :cursor="{ ...target, width: telemetry.size.width, height: telemetry.size.height }"
          :angle="telemetry.target_angle"
          box="dot"
          :color="THEME.C"
        />
      </StreamView>
      <div class="view-row ui-controls native-controls">
        <UiRow label="Zoom" inline><UiNumberField v-model="state.zoom" label="Zoom" bounded :min="1" /></UiRow>
        <UiButton class="capture" icon="camera" :disabled="capturing || !!capture.unavailable" :title="capture.unavailable ?? 'Take the pictures of this pose, and open them to save'" @click="runOneShot">Capture</UiButton>
      </div>
    </div>
    <div class="view">
      <StreamView
        class="stream"
        :title="ROLE.R"
        :feed="frameR"
        :theme="THEME.R"
      >
        <template #title>
          <MotionStatusTag :status="haltTag" />
          <span v-if="telemetry.split.r && !halted" class="split-tag" :style="{ color: THEME.R }" title="This eye is aimed on its own"><span class="word">independent</span></span>
        </template>
      </StreamView>
      <MirrorPad :refused="telemetry.refused.R" :short="telemetry.short.R" :waiting="waitingForCameras(telemetry)">
        <PosPad
          :pos="telemetry.volt.R"
          :lim="mirrorRange"
          :color="THEME.R"
          aria-label="Right mirror position"
          :title="padTitle('R')"
          :disabled="!telemetry.ready"
          class="ui-controls native-controls"
          @select="(p) => dragEye('r', p)"
        >
          <Line2D
            style="opacity: 0.5"
            :data="setpoint_volts.map((v) => v.r)"
            :focus-color="THEME.R"
            :focus="setpoint_select"
          />
        </PosPad>
      </MirrorPad>
    </div>
  </div>
  <Drawer v-model="drawer_height">
    <UiPanel>
      <RangeSlider
        v-model="state.verge"
        :min="1"
        :max="0"
        :neutral="0"
        :step="0.01"
      >
        <span>Verge Distance</span>
        <span>
          <template v-if="distance !== Infinity">
            {{ (distance / 1000).toFixed(4) }} <span class="text-unit">m</span>
          </template>
          <template v-else> &#x221E; </template>
        </span>
      </RangeSlider>
      <RangeSlider
        v-model="state.shift"
        :min="-0.5"
        :max="+0.5"
        :neutral="0"
        :step="0.1"
      >
        <span>Vertical Shift</span>
        <span> {{ plusSign(state.shift.toFixed(4)) }}&deg; </span>
      </RangeSlider>
    </UiPanel>
    <UiPanel class="capture-panel wide" title="Trigger" hint="Who starts an exposure: each camera, or the controller for both foveas at once">
      <template #head>
        <UiButton
          class="raster"
          :icon="capturing ? 'stop' : 'grid'"
          :disabled="!capturing && (!!capture.unavailable || !Array.isArray(points.output) || points.output.length === 0)"
          :title="capture.unavailable ?? (Array.isArray(points.output) && points.output.length ? 'Take the pictures of every set point in turn' : 'Add set points first')"
          @click="runRaster"
        >{{ capturing ? "Abort" : "Raster Capture" }}</UiButton>
      </template>
      <div class="capture-columns">
        <div>
          <!-- The choice stays enabled: the session decides when it takes effect (spec §trigger-sync). -->
          <UiSegmented v-model="captureMode" :options="CAPTURE_OPTIONS" wide :pending="capturePending" label="Capture mode" />
          <TriggerLine :status="captureStatus" @exposure="leftTile?.openMenu()" />
          <RangeSlider
            v-model="state.cap_stack"
            :min="1"
            :max="200"
            :neutral="1"
            :step="10"
          >
            <span>Capture Stack</span>
            <span>{{ state.cap_stack }}</span>
          </RangeSlider>
        </div>
        <div>
          <SetPointsEditor class="points" :points="points" title="Set points · x, y in degrees, then distance and shift, one point a line" />
        </div>
      </div>
    </UiPanel>
    <UiPanel>
      <UiRow label="Remote" title="What the remote display shows">
        <UiSelect v-model="state.remote_content" class="remote" label="Remote display" :options="REMOTE_OPTIONS" />
      </UiRow>
      <template v-if="state.remote_content === 'checker'">
        <RangeSlider v-model="state.checker_corners" :min="1" :max="20" :neutral="6" :step="1">
          <span>Corners</span>
          <span>{{ state.checker_corners }}</span>
        </RangeSlider>
        <RangeSlider v-model="state.checker_size_mm" :min="1" :max="100" :neutral="10" :step="1">
          <span>Checker Size</span>
          <span>{{ state.checker_size_mm }} <span class="text-unit">mm</span></span>
        </RangeSlider>
      </template>
    </UiPanel>
    <!-- Its place stays while it is empty, so that the first point moves no control. -->
    <UiPanel :class="{ unlisted: !listed }">
      <SetPointsList
        :points="points"
        :unit="['°', '°', Scale.millimeters]"
        v-model:select="setpoint_select"
        v-model:hover="setpoint_hover"
      />
    </UiPanel>
  </Drawer>
  <RemoteCanvasTeleport>
    <template v-if="state.remote_content === 'L+R'">
      <StereoFrameGuide
        :left-color="THEME.L"
        :right-color="THEME.R"
        :center-color="THEME.C"
      />
    </template>
    <Checker
      v-if="state.remote_content === 'checker'"
      :M="state.checker_corners"
      :invert="true"
      :size="state.checker_size_mm"
    />
  </RemoteCanvasTeleport>
</template>

<style scoped>
.cameras {
  --pad-column: calc(2 * var(--sp-8) + var(--h-caption));
  --picture-column: calc(2 * var(--sp-8) + 2 * var(--h-caption) + var(--sp-4) + var(--h-control) + var(--sp-12)); /* the closed drawer's handle is 12 px higher than the margin */
}
.view-row { display: flex; gap: var(--sp-8); inline-size: 100%; margin-block-start: var(--sp-4); }
.capture { flex: 1; }
.split { display: inline-grid; place-items: center; inline-size: var(--h-caption); block-size: var(--h-caption); }
.split-tag { font-size: var(--fs-label); white-space: nowrap; }
.split-tag::before { content: "⟂ "; }
@container caption (width < 345px) { .split-tag .word { display: none; } }
.remote { inline-size: var(--w-choice); }
/* As wide as two panels of a drawer. */
.capture-panel.wide { flex: 2 1 calc(var(--w-slider) + var(--w-slider-min)); max-inline-size: calc(var(--w-slider) + var(--w-slider) + 3 * var(--sp-8)); }
/* Four points in the height of three rows. */
.points { line-height: var(--h-table-row); }
.raster { inline-size: calc(50% - var(--sp-4)); margin-inline-start: auto; }
@media (width < 1000px) { .unlisted { display: none; } }
.capture-columns { flex: 1; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--sp-8); }
.capture-columns > div { display: flex; flex-direction: column; gap: var(--sp-2); min-inline-size: 0; }
</style>
