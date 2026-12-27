<!-- -------------------------------------------------
Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
This source code is licensed under the MIT license.
You may find the full license in project root directory.
--------------------------------------------------- -->
<!--
  Split Tracking — a thin client over the `split-tracking` session. Two
  INDEPENDENT single-eye visual servos. Each eye's PosView is a per-eye VOLTAGE
  pad (the manual-control `splitEye` idiom): dragging it MANUALLY STEERS that
  mirror (volts drive the mirror directly, stopping its servo); the user brings
  the target into the CENTER of the fovea view. On drag-END the tracker (re)inits
  on the FIXED 512² center tile and the servo engages, keeping whatever is now
  centered centered. The center wide view is context-only. Views are
  capturable/recordable (title-bar buttons).

  Renderer-zero-core: every `core` import here is TYPE-ONLY (erased at build).
-->
<script setup lang="ts">
import UiNumberField from "@src/ui/UiNumberField.vue";
import "@src/ui/native-controls.css";
import ClaimBadge from "@src/components/ClaimBadge.vue";
import { useMirrorVoltRange } from "@src/components/controller-session";
import { computed, reactive, ref } from "vue";
import { ROLE, THEME } from "@lib/camera-config";
import { useSession, usePipeView } from "@lib/orchestrator/client";
import { nodeId } from "@lib/orchestrator/graph-contract";
import type { Point2d } from "core/Geometry";
import Capture from "@src/capture";
import Recording from "@src/record";
import StreamView from "@src/components/StreamView.vue";
import "@src/ui/controls.css";
import { usePatched } from "@src/composables/liveInput";
import { refusalTitle } from "@src/components/controller-status";
import StateGlyph from "@src/components/StateGlyph.vue";
import PosView, { type Pos } from "@src/components/PosView.vue";
import Drawer from "@src/components/Drawer.vue";
import SingleSelect, { type SingleSelectOption } from "@src/inputs/single-select.vue";
import { splitTracking, type Eye } from "./contract";
import { MIN_TILE, MAX_TILE } from "./tracking";

const session = useSession(splitTracking, "split-tracking");
const { state, telemetry } = session;

/** Differential drive range of one mirror axis (V). */
const mirrorRange = useMirrorVoltRange();

// Title-bar camera-Capture toggle + RecordButton (shared facades register
// themselves via their module singletons — constructing is enough).
const capture = new Capture(session, "split-tracking");
new Recording(session, "split-tracking");

// Per-eye fovea pipes: L/R ride the ADVERTISED undistort pipe (a pipe-id
// string in state.undistort) with a convert fallback; C is context (convert).
const frameL = usePipeView(() =>
  state.serials?.L ? (state.undistort.L ?? nodeId.convert(state.serials.L)) : null,
);
const frameR = usePipeView(() =>
  state.serials?.R ? (state.undistort.R ?? nodeId.convert(state.serials.R)) : null,
);
const frameC = usePipeView(() =>
  state.serials?.C ? nodeId.convert(state.serials.C) : null,
);

// --- per-eye VOLTAGE steering pad + drag lifecycle --------------------------
// Each PosView is a per-eye voltage pad (`:pos` = the modelled mirror volts), exactly manual-control's `splitEye` idiom — NOT an image-pixel
// target picker. Dragging MANUALLY STEERS that mirror (volts drive it directly,
// stopping its servo); releasing arms the tracker on the FIXED center tile and
// engages the servo. `dragging[eye]` is non-null exactly while that side is
// being steered, doubling as the status/overlay flag. Fully independent per eye.
const dragging = reactive<Record<Eye, boolean>>({ L: false, R: false });

function onSteer(eye: Eye, p: Pos | null): void {
  if (p) {
    // Non-null volt → manual mirror steer (sets that eye's volt, stops its servo).
    dragging[eye] = true;
    void session.call("steerEye", { eye, volt: p });
  } else {
    // Release → arm the tracker on the fixed center tile + engage the servo.
    dragging[eye] = false;
    void session.call("armCenter", { eye });
  }
}

// --- per-eye view model (annotations in IMAGE-PIXEL space) ------------------
// The tile box / crosshair / bbox draw in the StreamView default slot, whose
// SVG viewBox is `0 0 width height` (pixel-accurate on the displayed frame).
// The 512² tracker tile is ALWAYS drawn at the fovea FRAME CENTER (never at a
// drag position) — that is where the tracker (re)inits on drag-END. The live
// tracked bbox/center is drawn from telemetry when found.
function viewModel(eye: Eye) {
  const size = telemetry.size[eye];
  const c: Point2d = { x: size.width / 2, y: size.height / 2 };
  const t = telemetry.tracked[eye];
  const { w, h } = state.tile;
  return {
    size,
    center: c,
    stroke: Math.max(size.width, size.height, 1) * 0.003,
    // Fixed center tile: the tracker template, always at frame center.
    tile: { x: c.x - w / 2, y: c.y - h / 2, w, h },
    tileLabel: `${w}×${h}`,
    tracked: t,
    status: statusOf(eye),
  };
}
const L = computed(() => viewModel("L"));
const R = computed(() => viewModel("R"));

/** The motion status naming this eye, or both. */
function blockedFor(eye: Eye) {
  const b = telemetry.blocked;
  return b && (!b.eye || b.eye === eye) ? b : null;
}

function statusOf(eye: Eye): { text: string; tone: string } {
  if (telemetry.blocked?.kind === "halted") return { text: telemetry.blocked.text, tone: "danger" };
  if (dragging[eye]) return { text: "steering", tone: "warn" };
  if (telemetry.tracking[eye]) return { text: "tracking", tone: "ok" };
  const t = telemetry.tracked[eye];
  if (t && !t.found) return { text: "lost", tone: "danger" };
  if (telemetry.tracker_fault) return { text: "no tracker", tone: "danger" };
  const b = blockedFor(eye);
  if (b) return { text: b.eye ? b.text.slice(2) : b.text, tone: b.state === "fault" ? "danger" : "warn" };
  return { text: "idle", tone: "muted" };
}

const statusTitle = (eye: Eye) => blockedFor(eye)?.title ?? telemetry.tracker_fault ?? undefined;

const deg = (rad: number) => (rad * 180 / Math.PI).toFixed(3);

function servoTitle(eye: Eye): string | undefined {
  const s = telemetry.servo[eye];
  if (!s?.errorPx) return undefined;
  return [
    `Error ${s.errorPx.x.toFixed(1)}, ${s.errorPx.y.toFixed(1)} px`,
    s.correctionRad && `correction ${deg(s.correctionRad.x)}°, ${deg(s.correctionRad.y)}°`,
    s.latencyMs != null && `latency ${s.latencyMs.toFixed(0)} ms`,
    `${s.used} steps · ${s.skipped} skipped`,
  ].filter(Boolean).join(" · ");
}

// --- drawer controls --------------------------------------------------------
const TRACKER_OPTIONS: readonly SingleSelectOption<"hybrid" | "kcf">[] = [
  { value: "hybrid", label: "Hybrid", hint: "KCF fast path + template re-lock" },
  { value: "kcf", label: "KCF", hint: "single correlation-filter tracker" },
];
const trackerType = computed<"hybrid" | "kcf">({
  get: () => state.tracker_type,
  set: (v) => void session.call("setTrackerType", { type: v }),
});

// Square tile: one field driving both w and h, clamped to the tracker limits.
const tileSize = usePatched(() => state.tile.w, (v) => {
  const n = Math.min(MAX_TILE, Math.max(MIN_TILE, Math.round(v || 0)));
  return session.patch({ "tile.w": n, "tile.h": n });
});

const kp = usePatched(() => state.gains.kp, (v) => session.patch({ "gains.kp": v || 0 }));
const ki = usePatched(() => state.gains.ki, (v) => session.patch({ "gains.ki": v || 0 }));
const kd = usePatched(() => state.gains.kd, (v) => session.patch({ "gains.kd": v || 0 }));

// One-shot camera capture (title-bar record button handles recording).
const capturing = ref(false);
async function runCapture(): Promise<void> {
  if (capturing.value) return;
  capturing.value = true;
  try {
    await capture.capture();
    window.foveaBridge.openDebugWindow("split-tracking", "capture");
  } finally {
    capturing.value = false;
  }
}

const drawer_height = ref(0);
</script>

<template>
  <div
    class="stage"
    :style="{ '--p': (drawer_height ? drawer_height + 20 : 0) + 'px' }"
  >
    <!-- LEFT FOVEA (primary) -->
    <div class="view primary">
      <StreamView class="stream" :title="ROLE.L" :feed="frameL" :theme="THEME.L">
        <!-- frame-center crosshair -->
        <line :x1="L.center.x" :y1="0" :x2="L.center.x" :y2="L.size.height"
          :stroke="THEME.L" :stroke-width="L.stroke" stroke-dasharray="6 6" opacity="0.5" />
        <line :x1="0" :y1="L.center.y" :x2="L.size.width" :y2="L.center.y"
          :stroke="THEME.L" :stroke-width="L.stroke" stroke-dasharray="6 6" opacity="0.5" />
        <!-- 512² tracker tile, FIXED at the fovea frame center (where the
             tracker (re)inits on drag-END) — it does NOT move with a drag -->
        <rect :x="L.tile.x" :y="L.tile.y" :width="L.tile.w" :height="L.tile.h"
          fill="none" :stroke="THEME.L" :stroke-width="L.stroke" stroke-dasharray="12 8" />
        <text :x="L.tile.x + L.stroke * 2" :y="L.tile.y - L.stroke * 2"
          :font-size="L.size.height * 0.035" :fill="THEME.L" font-family="var(--font-mono)">
          {{ L.tileLabel }}
        </text>
        <!-- live tracked bbox + center dot (when found) -->
        <template v-if="L.tracked?.found">
          <rect v-if="L.tracked.bbox" :x="L.tracked.bbox.x" :y="L.tracked.bbox.y"
            :width="L.tracked.bbox.width" :height="L.tracked.bbox.height"
            fill="none" :stroke="THEME.L" :stroke-width="L.stroke * 1.5" />
          <circle v-if="L.tracked.center" :cx="L.tracked.center.x" :cy="L.tracked.center.y"
            :r="L.stroke * 3" :fill="THEME.L" />
        </template>
      </StreamView>
      <div class="pad-frame" :class="{ 'ui-refused': telemetry.refused.L }" :title="refusalTitle(telemetry.refused.L)"
        :aria-invalid="telemetry.refused.L ? true : undefined">
        <PosView
          :pos="telemetry.volt.L"
          :lim="mirrorRange"
          :color="THEME.L"
          unit="V"
          style="width: 100%"
          @select="(p) => onSteer('L', p)"
        />
      </div>
      <div class="status" :class="L.status.tone" :title="servoTitle('L')">
        <span class="dot"></span><span class="text">{{ ROLE.L }} — {{ L.status.text }}</span>
        <StateGlyph class="blocked" :class="{ hidden: !blockedFor('L') }" :state="blockedFor('L')?.state ?? 'warning'" :title="blockedFor('L')?.title" />
      </div>
    </div>

    <!-- CENTER WIDE (context / secondary) -->
    <div class="view context">
      <StreamView class="stream" :title="ROLE.C" :feed="frameC" :theme="THEME.C" />
      <div class="context-note">context</div>
    </div>

    <!-- RIGHT FOVEA (primary) -->
    <div class="view primary">
      <StreamView class="stream" :title="ROLE.R" :feed="frameR" :theme="THEME.R">
        <line :x1="R.center.x" :y1="0" :x2="R.center.x" :y2="R.size.height"
          :stroke="THEME.R" :stroke-width="R.stroke" stroke-dasharray="6 6" opacity="0.5" />
        <line :x1="0" :y1="R.center.y" :x2="R.size.width" :y2="R.center.y"
          :stroke="THEME.R" :stroke-width="R.stroke" stroke-dasharray="6 6" opacity="0.5" />
        <!-- 512² tracker tile, FIXED at the fovea frame center -->
        <rect :x="R.tile.x" :y="R.tile.y" :width="R.tile.w" :height="R.tile.h"
          fill="none" :stroke="THEME.R" :stroke-width="R.stroke" stroke-dasharray="12 8" />
        <text :x="R.tile.x + R.stroke * 2" :y="R.tile.y - R.stroke * 2"
          :font-size="R.size.height * 0.035" :fill="THEME.R" font-family="var(--font-mono)">
          {{ R.tileLabel }}
        </text>
        <template v-if="R.tracked?.found">
          <rect v-if="R.tracked.bbox" :x="R.tracked.bbox.x" :y="R.tracked.bbox.y"
            :width="R.tracked.bbox.width" :height="R.tracked.bbox.height"
            fill="none" :stroke="THEME.R" :stroke-width="R.stroke * 1.5" />
          <circle v-if="R.tracked.center" :cx="R.tracked.center.x" :cy="R.tracked.center.y"
            :r="R.stroke * 3" :fill="THEME.R" />
        </template>
      </StreamView>
      <div class="pad-frame" :class="{ 'ui-refused': telemetry.refused.R }" :title="refusalTitle(telemetry.refused.R)"
        :aria-invalid="telemetry.refused.R ? true : undefined">
        <PosView
          :pos="telemetry.volt.R"
          :lim="mirrorRange"
          :color="THEME.R"
          unit="V"
          style="width: 100%"
          @select="(p) => onSteer('R', p)"
        />
      </div>
      <div class="status" :class="R.status.tone" :title="servoTitle('R')">
        <span class="dot"></span><span class="text">{{ ROLE.R }} — {{ R.status.text }}</span>
        <StateGlyph class="blocked" :class="{ hidden: !blockedFor('R') }" :state="blockedFor('R')?.state ?? 'warning'" :title="blockedFor('R')?.title" />
      </div>
    </div>
  </div>

  <Drawer v-model="drawer_height">
    <div class="controls ui-controls native-controls">

      <div class="field">
        <span class="label">Tracker</span>
        <SingleSelect v-model="trackerType" :options="TRACKER_OPTIONS" />
      </div>

      <div class="field">
        <span class="label">Tile Size</span>
        <ClaimBadge v-slot="{ claimed }" :session :paths="['tile.w', 'tile.h']" class="tile"><label class="num">
          <UiNumberField v-model="tileSize" :disabled="claimed" label="Tile size" :title="`${MIN_TILE}–${MAX_TILE} px`" unit="px" bounded :min="MIN_TILE" :max="MAX_TILE" :step="16" :digits="0" />
        </label></ClaimBadge>
      </div>

      <div class="field">
        <span class="label">PID Gains</span>
        <div class="gains">
          <ClaimBadge v-slot="{ claimed }" :session :paths="['gains.kp']"><label><span>Kp</span><UiNumberField v-model="kp" :disabled="claimed" label="Kp" :min="0" :max="100" :step="0.05" :digits="3" /></label></ClaimBadge>
          <ClaimBadge v-slot="{ claimed }" :session :paths="['gains.ki']"><label><span>Ki</span><UiNumberField v-model="ki" :disabled="claimed" label="Ki" :min="0" :max="100" :step="0.01" :digits="3" /></label></ClaimBadge>
          <ClaimBadge v-slot="{ claimed }" :session :paths="['gains.kd']"><label><span>Kd</span><UiNumberField v-model="kd" :disabled="claimed" label="Kd" :min="0" :max="100" :step="0.01" :digits="3" /></label></ClaimBadge>
        </div>
      </div>

      <div class="field">
        <span class="label">Status</span>
        <div class="status-rows">
          <div class="status" :class="L.status.tone" :title="statusTitle('L')"><span class="dot"></span><span class="text">{{ ROLE.L }} — {{ L.status.text }}</span></div>
          <div class="status" :class="R.status.tone" :title="statusTitle('R')"><span class="dot"></span><span class="text">{{ ROLE.R }} — {{ R.status.text }}</span></div>
        </div>
      </div>

      <div class="field">
        <span class="label">Capture</span>
        <button class="capture-btn" :disabled="capturing || !!capture.unavailable" :title="capture.unavailable ?? 'Capture one frame of each camera'" @click="runCapture">
          {{ capturing ? "Capturing…" : "Capture Frame" }}
        </button>
      </div>
    </div>
  </Drawer>
</template>

<style scoped lang="scss">
.stage {
  --p: 0; // drawer-height bottom reserve (bound inline from drawer_height)
  position: relative;
  display: flex;
  justify-content: space-evenly;
  align-items: flex-start;
  flex-wrap: wrap;
  flex-direction: row;
  width: 100%;
  padding: 1em 0 calc(1em + var(--p)) 0;
  margin: 0;

  .view {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: flex-start;
  }

  .primary {
    width: 32vw;
    .stream {
      width: 32vw;
      height: 24vw;
    }
  }

  // Center wide is context-only: smaller and visually recessed.
  .context {
    width: 22vw;
    align-self: center;
    opacity: 0.85;
    .stream {
      width: 22vw;
      height: 16.5vw;
    }
    .context-note {
      margin-top: 0.4em;
      font-size: 0.75em;
      letter-spacing: 0.1em;
      text-transform: uppercase;
      color: var(--text-faint);
    }
  }
}

// Borderless-inline status pill (faint bg, no constant border).
.status {
  display: flex;
  align-items: center;
  gap: 0.6ch;
  margin-top: 0.4em;
  padding: 0.2em 0.7em;
  border-radius: 0.3em;
  font-size: 0.85em;
  font-family: var(--font-mono);
  background: var(--tint-1);
  color: var(--text-dim);

  .dot {
    flex: none;
    width: 0.6em;
    height: 0.6em;
    border-radius: 50%;
    background: currentColor;
  }
  .text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  &.ok { color: var(--ok); }
  &.warn { color: var(--warn); }
  &.danger { color: var(--danger-text); }
  &.muted { color: var(--text-muted); }
  .blocked { margin-inline-start: 0.3em; vertical-align: middle; }
  .hidden { visibility: hidden; }
}

.controls {
  display: flex;
  flex-direction: column;
  gap: 0.9em;
  padding: 1em;


  .field {
    display: flex;
    flex-direction: column;
    gap: 0.35em;

    .label {
      font-size: 0.8em;
      font-weight: 600;
      opacity: 0.7;
      text-transform: uppercase;
      letter-spacing: 0.02em;
    }
  }

  .number { width: 11ch; }

  .num {
    display: flex;
    align-items: center;
    gap: 1ch;
  }

  .tile { inline-size: fit-content; }

  .gains {
    display: flex;
    gap: 1em;
    label {
      display: flex;
      align-items: center;
      gap: 0.6ch;
      span { color: var(--text-muted); font-size: 0.85em; }
    }
  }

  .status-rows {
    display: flex;
    flex-direction: column;
    gap: 0.35em;
    .status { margin-top: 0; }
  }

  .capture-btn {
    align-self: flex-start;
    padding: 0.45em 1.1em;
    border: none;
    border-radius: 0.3em;
    background: var(--tint-2);
    color: var(--text);
    cursor: pointer;
    &:hover:not(:disabled) { filter: brightness(1.2); }
    &:disabled { opacity: 0.5; cursor: not-allowed; }
  }
}
</style>
