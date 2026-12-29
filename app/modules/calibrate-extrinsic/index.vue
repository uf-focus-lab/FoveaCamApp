<!-- -------------------------------------------------
Copyright (c) 2025 Yuxuan Zhang, dev@z-yx.cc
This source code is licensed under the MIT license.
You may find the full license in project root directory.
--------------------------------------------------- -->
<!--
  Extrinsic calibration wizard — a thin client over the `calibrate-extrinsic`
  session (three marker trackers, step-dependent actuation, a persisted records
  list; FIN review is SVG-only). Behavior spec: docs/spec/application/calibrate-extrinsic.md.
-->
<script setup lang="ts">
import { useMirrorVoltRange, usePendingWrites } from "@src/components/controller-session";
import PendingWrites from "@src/components/PendingWrites.vue";
import { computed, ref, shallowRef, watch, watchEffect } from "vue";
import { ROLE, THEME } from "@lib/camera-config";
import { useAppConfig } from "@lib/config";
import { useTripleBaseline } from "@lib/triple-baseline";
import { useController, useSession, usePipeView, usePidOverride } from "@lib/orchestrator/client";
import { nodeId } from "@lib/orchestrator/graph-contract";
import { readUrlParam, writeUrlState } from "@lib/url-state";
import { degrees } from "@lib/util";
import type { Point2d } from "core/Geometry";
import { calibrateExtrinsic, type SequenceFault } from "./contract";
import { statusOver } from "@lib/motion-status";
import { connectorError } from "@lib/connector/types";
import { useConnectorState } from "@src/connector/use-connector";
import MotionStatusTag from "@src/components/MotionStatusTag.vue";
import FollowTag from "@src/components/FollowTag.vue";
import StateGlyph from "@src/components/StateGlyph.vue";
import Recording from "@src/record";
import Capture from "@src/capture";
import StreamView from "@src/components/StreamView.vue";
import "@src/ui/native-controls.css";
import MirrorPad from "@src/components/MirrorPad.vue";
import CalibrationMarks from "@src/components/CalibrationMarks.vue";
import Store from "@lib/store";
import { EXTRINSIC_STORE, type CalibrationRecord } from "@lib/calibration-records";
import type { ExtrinsicDataset } from "@lib/camera-config";
import {
  OVERLAY_DOC,
  OVERLAY_OFF,
  overlayActiveForRole,
  type OverlayState,
} from "@lib/calibration-overlay";
import PosPad, { type Pos } from "@src/components/PosPad.vue";
import { waitingForCameras } from "@src/components/not-ready";
import MarkerDetection from "./MarkerDetection.vue";
import PlatformStrip from "./PlatformStrip.vue";
import { blocks, platformOf } from "./sequence-view";
import MarkerTargetInputs from "@src/components/MarkerTargetInputs.vue";
import Line2D from "@src/components/Line2D.vue";
import NavBack from "@src/components/NavBack.vue";
import RemoteCanvasTeleport from "@src/components/RemoteCanvasTeleport.vue";
import Marker from "@src/graphics/Marker.vue";
import CrossHair from "@src/graphics/CrossHair.vue";
import FrameCursor from "@src/components/FrameCursor.vue";
import RangeSlider from "@src/ui/RangeSlider.vue";
import Drawer from "@src/components/Drawer.vue";
import UiButton from "@src/ui/UiButton.vue";

const app_config = await useAppConfig();
const drawer_height = ref(0);
const session = useSession(calibrateExtrinsic, "calibrate-extrinsic");
const ctrl = useController();
const { state, telemetry } = session;
// Title-bar RecordButton + camera-icon Capture toggle (shared facades).
new Recording(session, "calibrate-extrinsic");
new Capture(session, "calibrate-extrinsic");

// State-in-URL: `?step=FIN` seeds the session once on load, then the URL tracks
// every step change (replaceState) so a restart lands on the same screen.
{
  const seed = readUrlParam("step");
  if (seed === "CAL" || seed === "FIN" || seed === "PRV")
    void session.call("setStep", { step: seed }, { expected: ["not_ready"] }); // the app may not be open yet
}
watchEffect(() => writeUrlState({ step: state.step }));

// Raw L/C/R previews ride the native camera:<serial> pipe; marker overlays draw
// client-side from telemetry.detection.
const pipe = (role: "L" | "C" | "R") =>
  usePipeView(() => (state.serials?.[role] ? nodeId.convert(state.serials[role]) : null));
const frameL = pipe("L");
const frameC = pipe("C");
const frameR = pipe("R");

const marker_size = computed(() => app_config.cal_marker_size_mm);
const marker_ratio = computed(() => app_config.cal_marker_ratio);

// Live extrinsic OVERLAY: a Settings toggle (main-backed store doc) draws a
// record's observed-vs-projected marks over the raw stream when it targets this
// eye. `img_points` are sensor pixels — the StreamView slot's coordinate space.
const overlayState = await Store.open<OverlayState, OverlayState>(OVERLAY_DOC, {
  ...OVERLAY_OFF,
});
const overlayRecord = ref<CalibrationRecord | null>(null);
watchEffect(async () => {
  const id = overlayState.recordId;
  overlayRecord.value = id
    ? await Store.read<CalibrationRecord | null>([EXTRINSIC_STORE, id], null)
    : null;
});
/** The extrinsic dataset to overlay for this eye, or null. Extrinsic-only (the
 *  overlay draws observed-vs-projected marks from an ExtrinsicDataset). */
function overlayFor(role: "L" | "R"): ExtrinsicDataset | null {
  const rec = overlayActiveForRole(overlayState, role) ? overlayRecord.value : null;
  return rec && rec.inner.kind === "extrinsic" ? rec.inner.dataset : null;
}
const center_marker_size = computed(() => marker_size.value * marker_ratio.value);
// Live per-triple baseline: the marker pair sits at ±baseline/2, resolved
// reactively from the triple's `baseline_mm` (legacy app value, else 200).
const baseline = useTripleBaseline(() => state.configPath);

const connector = useConnectorState();
const platform = computed(() => platformOf(connector.value));
const running = computed(() => telemetry.sequence.phase !== "idle");
const blocked = computed(() => blocks({
  platform: platform.value,
  sequence: telemetry.sequence,
  notReady: !telemetry.ready ? "The app is not ready" : ctrl.telemetry.connected ? null : "The controller is not connected",
  halted: telemetry.motion_status?.kind === "halted",
  // A frozen tracker after camera loss must not stay capturable.
  untracked: (["L", "C", "R"] as const).filter((role) => !telemetry.detection[role] || !telemetry.detectionFresh[role]),
}));

const captureFault = shallowRef<SequenceFault | null>(null);
async function capture() {
  captureFault.value = null;
  try {
    await session.call("capture", undefined);
  } catch (error) {
    const { code, message } = connectorError(error);
    captureFault.value = { code, message };
  }
}
watch(running, () => { captureFault.value = null; });

// The pad's marker follows the LIVE modelled mirror pose (session
// `mirror` telemetry, fed at a fixed throttle); none, and no drag, until the app is open.
const livePos = computed(() => (telemetry.ready && telemetry.mirror) || { left: null, right: null });
/** Why the pads are off. */
const padBlock = computed(() => waitingForCameras(telemetry) ?? (telemetry.mirror ? undefined : "No controller connected"));
const pendingWrites = usePendingWrites();
/** Differential drive range of one mirror axis (V). */
const mirrorRange = useMirrorVoltRange();

const hover_record = ref<number | null>(null);

// Per-eye PID-node override proxies (CAL visual servo): dragging a pad pins
// that eye's servo output; release emits null → the proxy releases (seeded resume).
const overrideL = usePidOverride<typeof calibrateExtrinsic, Pos>(session, {
  stateKey: "pidOverrideL",
  command: "pidOverrideL",
});
const overrideR = usePidOverride<typeof calibrateExtrinsic, Pos>(session, {
  stateKey: "pidOverrideR",
  command: "pidOverrideR",
});
const sampleNumber = (index: number) => index.toString().padStart(2, "0");
function printAngle(a: Point2d): string {
  return `X ${degrees(a.x).toFixed(2)}°, Y ${degrees(a.y).toFixed(2)}°`;
}

// PRV: drag on the center view tests the fitted regressions.
function onPrvCursor(c: (Point2d & { buttons: number }) | null) {
  if (c && (c.buttons & 1) !== 0) session.call("setPreviewTarget", { p: { x: c.x, y: c.y } });
}

// FIN review is SVG-only (records carry points, no image). Points are absolute
// sensor px, so fit the viewBox to each polygon's own bounding box + padding.
function bbox(points: Point2d[]): string {
  if (points.length === 0) return "0 0 1 1";
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  const x0 = Math.min(...xs), x1 = Math.max(...xs);
  const y0 = Math.min(...ys), y1 = Math.max(...ys);
  const w = Math.max(x1 - x0, 1);
  const h = Math.max(y1 - y0, 1);
  const pad = Math.max(w, h) * 0.2;
  return `${x0 - pad} ${y0 - pad} ${w + pad * 2} ${h + pad * 2}`;
}
</script>

<template>
  <template v-if="state.step === 'CAL'">
    <!-- --p reserves the drawer's height below the content (manual-control
         idiom) so the fixed drawer never obscures the scrollable tail. -->
    <div
      class="cameras"
      :style="{ '--p': (drawer_height ? drawer_height + 20 : 0) + 'px' }"
    >
      <div class="view">
        <StreamView class="stream" :title="ROLE.L" :feed="frameL" :theme="THEME.L">
          <template #title><FollowTag :status="statusOver(telemetry.motion_status, 'L')" @follow="session.call('follow', undefined)" /></template>
          <MarkerDetection
            v-if="telemetry.detection.L"
            :points="telemetry.detection.L.points"
            :id="state.targetId.L"
            :color="THEME.L"
          />
          <CalibrationMarks v-if="overlayFor('L')" :dataset="overlayFor('L')!" :computed="!!overlayRecord?.inner.computed" />
        </StreamView>
        <MarkerTargetInputs :session="session" role="L" :detected="!!telemetry.detection.L" />
        <MirrorPad :refused="telemetry.refused.L" :short="telemetry.short.L" :waiting="padBlock">
          <PosPad
            class="ui-controls native-controls"
            :pos="livePos.left"
            :lim="mirrorRange"
            :color="THEME.L"
            aria-label="Left mirror position"
            @select="(p) => (overrideL.value = p)"
          >
            <Line2D
              :data="[...telemetry.records.map((r) => r.L.voltage), ...(livePos.left ? [livePos.left] : [])]"
              :focus="hover_record"
              :focus-color="THEME.L"
            />
          </PosPad>
        </MirrorPad>
      </div>
      <div class="view">
        <StreamView class="stream" :title="ROLE.C" :feed="frameC" :theme="THEME.C">
          <MarkerDetection
            v-if="telemetry.detection.C"
            :points="telemetry.detection.C.points"
            :id="state.targetId.C"
            :color="THEME.C"
          />
          <!-- LOCKED-state crosshair: edge-to-
               cursor cross through the tracked center marker with the wide-
               camera angle readout (undistort mapping, session-published). -->
          <FrameCursor
            :cursor="telemetry.detectionFresh.C ? telemetry.center_cursor : null"
            :angle="telemetry.center_angle"
            box="rect"
            :color="THEME.C"
          />
        </StreamView>
        <MarkerTargetInputs :session="session" role="C" :detected="!!telemetry.detection.C" />
        <div class="actions ui-controls native-controls">
          <UiButton variant="primary" :disabled="!!blocked.capture" :title="blocked.capture ?? 'Capture a sample'" @click="capture">Capture</UiButton>
          <UiButton variant="danger" :disabled="!!blocked.samples || !telemetry.records.length" :title="blocked.samples ?? 'Delete all samples'"
            @click="session.call('clearRecords', undefined)">Clear</UiButton>
          <UiButton :disabled="!!blocked.samples || !telemetry.records.length" :title="blocked.samples ?? 'Fit the samples'"
            @click="session.call('finalize', undefined)">Finalize</UiButton>
        </div>
        <PlatformStrip :session="session" :platform="platform" :blocks="blocked" />
        <div class="samples monospace">
          <span>Samples {{ telemetry.records.length }}</span>
          <span v-if="captureFault" class="fault" role="alert" :title="captureFault.message">
            <StateGlyph state="fault" :size="12" :title="captureFault.message" />{{ captureFault.code }}
          </span>
        </div>
        <div class="records monospace ui-controls native-controls">
          <div
            v-for="[index, record] in [...telemetry.records.entries()].reverse()"
            :key="index"
            @mouseenter="hover_record = index"
            @mouseleave="hover_record = null"
          >
            <span>[{{ sampleNumber(index) }}] {{ printAngle(record.C.angle) }}</span>
            <UiButton variant="quiet" icon="close" :disabled="!!blocked.samples" :title="blocked.samples ?? `Delete sample ${sampleNumber(index)}`"
              :aria-label="`Delete sample ${sampleNumber(index)}`" @click="session.call('removeRecord', { index })" />
          </div>
        </div>
      </div>
      <div class="view">
        <StreamView class="stream" :title="ROLE.R" :feed="frameR" :theme="THEME.R">
          <template #title><FollowTag :status="statusOver(telemetry.motion_status, 'R')" @follow="session.call('follow', undefined)" /></template>
          <MarkerDetection
            v-if="telemetry.detection.R"
            :points="telemetry.detection.R.points"
            :id="state.targetId.R"
            :color="THEME.R"
          />
          <CalibrationMarks v-if="overlayFor('R')" :dataset="overlayFor('R')!" :computed="!!overlayRecord?.inner.computed" />
        </StreamView>
        <MarkerTargetInputs :session="session" role="R" :detected="!!telemetry.detection.R" />
        <MirrorPad :refused="telemetry.refused.R" :short="telemetry.short.R" :waiting="padBlock">
          <PosPad
            class="ui-controls native-controls"
            :pos="livePos.right"
            :lim="mirrorRange"
            :color="THEME.R"
            aria-label="Right mirror position"
            @select="(p) => (overrideR.value = p)"
          >
            <Line2D
              :data="[...telemetry.records.map((r) => r.R.voltage), ...(livePos.right ? [livePos.right] : [])]"
              :focus="hover_record"
              :focus-color="THEME.R"
            />
          </PosPad>
        </MirrorPad>
      </div>
    </div>
    <Drawer v-model="drawer_height">
      <div class="options">
        <RangeSlider v-model="app_config.cal_marker_size_mm" :min="10" :max="120" :neutral="60" :step="1">
          <span>Marker Size</span>
          <span>{{ app_config.cal_marker_size_mm.toFixed(1) }} mm</span>
        </RangeSlider>
        <RangeSlider v-model="app_config.cal_marker_ratio" :min="0.2" :max="1.2" :neutral="1.0" :step="0.02">
          <span>Center Marker</span>
          <span>{{ (app_config.cal_marker_ratio * 100).toFixed(0) }}%</span>
        </RangeSlider>
        <!-- The CAL visual-servo gain, live (the session restarts
             the servo debounced; velocity-form — one real gain; see contract). -->
        <RangeSlider v-model="state.servoGain" :min="1" :max="64" :neutral="16" :step="1">
          <span>Servo Gain</span>
          <span>{{ state.servoGain.toFixed(0) }}</span>
        </RangeSlider>
      </div>
    </Drawer>
    <RemoteCanvasTeleport>
      <CrossHair :cx="baseline / 2 + marker_size" :cy="center_marker_size" weight="2" />
      <Marker :id="state.targetId.L" :size="marker_size" :cx="-baseline / 2" />
      <Marker :id="state.targetId.R" :size="marker_size" :cx="baseline / 2" />
      <Marker :id="state.targetId.C" :size="center_marker_size" />
    </RemoteCanvasTeleport>
  </template>

  <div v-else-if="state.step === 'FIN'" class="finalize" style="padding-top: 4em">
    <!-- Fit-quality header: pose count against the fit-gate
         minimum + per-eye RMS residuals of the fit that just ran. -->
    <div class="fit-quality monospace" v-if="telemetry.fin">
      <span :style="{ color: telemetry.fin.samples >= telemetry.fin.minSamples ? 'var(--ok)' : 'var(--danger-text)' }">
        {{ telemetry.fin.samples }} / {{ telemetry.fin.minSamples }} poses minimum
      </span>
      <span v-if="telemetry.fin.samples < telemetry.fin.minSamples">
        — capture more poses; the fit is gated below the minimum
      </span>
      <span v-else-if="telemetry.fin.rmsL !== null && telemetry.fin.rmsR !== null">
        · RMS residual L {{ telemetry.fin.rmsL.toFixed(3) }} V · R {{ telemetry.fin.rmsR.toFixed(3) }} V
      </span>
    </div>
    <template v-for="(r, i) in telemetry.records" :key="i">
      <div class="divider" v-if="i > 0"></div>
      <div class="record">
        <div class="frame-box">
          <span class="frame-title">{{ ROLE.L }}</span>
          <svg :viewBox="bbox(r.L.img_pts)" style="width: 100%; height: 100%">
            <polygon
              v-if="r.L.img_pts.length"
              :points="r.L.img_pts.map((p) => `${p.x},${p.y}`).join(' ')"
              fill="none"
              :stroke="THEME.L"
              stroke-width="2"
              vector-effect="non-scaling-stroke"
            />
          </svg>
        </div>
        <div class="frame-box">
          <span class="frame-title">{{ ROLE.C }}</span>
          <svg :viewBox="bbox(r.C.img_pts)" style="width: 100%; height: 100%">
            <polygon
              v-if="r.C.img_pts.length"
              :points="r.C.img_pts.map((p) => `${p.x},${p.y}`).join(' ')"
              fill="none"
              :stroke="THEME.C"
              stroke-width="2"
              vector-effect="non-scaling-stroke"
            />
          </svg>
        </div>
        <div class="frame-box">
          <span class="frame-title">{{ ROLE.R }}</span>
          <svg :viewBox="bbox(r.R.img_pts)" style="width: 100%; height: 100%">
            <polygon
              v-if="r.R.img_pts.length"
              :points="r.R.img_pts.map((p) => `${p.x},${p.y}`).join(' ')"
              fill="none"
              :stroke="THEME.R"
              stroke-width="2"
              vector-effect="non-scaling-stroke"
            />
          </svg>
        </div>
        <!-- Per-record residual: volt distance between the fit's
             prediction at this record's angle and its RECORDED voltage. -->
        <div class="residual monospace" v-if="telemetry.fin?.residuals[i]">
          <template v-if="telemetry.fin.residuals[i].L !== null">
            ΔL {{ telemetry.fin.residuals[i].L!.toFixed(3) }} V
          </template>
          <template v-if="telemetry.fin.residuals[i].R !== null">
            · ΔR {{ telemetry.fin.residuals[i].R!.toFixed(3) }} V
          </template>
        </div>
      </div>
    </template>
    <NavBack class="ui-controls native-controls" @back="session.call('setStep', { step: 'CAL' })">
      <span>Back to Calibration</span>
      <div style="flex-grow: 1"></div>
      <UiButton :disabled="!telemetry.finalized" @click="session.call('setStep', { step: 'PRV' })">Preview Results</UiButton>
      <!-- Never saveable without a successful fit over captured
           records (the session gates the command identically). -->
      <UiButton variant="primary" :disabled="!telemetry.finalized || telemetry.records.length === 0" @click="session.call('confirm', undefined)">Confirm and Save</UiButton>
      <PendingWrites :count="pendingWrites" />
    </NavBack>
  </div>

  <div v-else-if="state.step === 'PRV'" class="cameras preview">
    <div class="view">
      <StreamView class="stream" :title="ROLE.L" :feed="frameL" :theme="THEME.L">
        <template #title><MotionStatusTag :status="statusOver(telemetry.motion_status, 'L')" /></template>
      </StreamView>
      <MirrorPad :refused="telemetry.refused.L" :short="telemetry.short.L">
        <PosPad class="ui-controls native-controls" :pos="telemetry.preview.pos.L" :lim="mirrorRange" :color="THEME.L" aria-label="Left mirror position" />
      </MirrorPad>
    </div>
    <div class="view">
      <StreamView class="stream" :title="ROLE.C" :feed="frameC" :theme="THEME.C" @mouse="onPrvCursor">
        <circle
          v-if="telemetry.preview.cursor_l"
          :cx="telemetry.preview.cursor_l.x"
          :cy="telemetry.preview.cursor_l.y"
          r="6"
          :fill="THEME.L"
        />
        <circle
          v-if="telemetry.preview.cursor_r"
          :cx="telemetry.preview.cursor_r.x"
          :cy="telemetry.preview.cursor_r.y"
          r="6"
          :fill="THEME.R"
        />
      </StreamView>
    </div>
    <div class="view">
      <StreamView class="stream" :title="ROLE.R" :feed="frameR" :theme="THEME.R">
        <template #title><MotionStatusTag :status="statusOver(telemetry.motion_status, 'R')" /></template>
      </StreamView>
      <MirrorPad :refused="telemetry.refused.R" :short="telemetry.short.R">
        <PosPad class="ui-controls native-controls" :pos="telemetry.preview.pos.R" :lim="mirrorRange" :color="THEME.R" aria-label="Right mirror position" />
      </MirrorPad>
    </div>
    <NavBack class="ui-controls native-controls" @back="session.call('setStep', { step: 'FIN' })">
      <span>Back to Summarize</span>
      <div style="flex-grow: 1"></div>
      <UiButton variant="primary" :disabled="telemetry.saved" @click="session.call('confirm', undefined)">Confirm and Save</UiButton>
      <PendingWrites :count="pendingWrites" />
    </NavBack>
  </div>
</template>

<style scoped lang="scss">
.cameras {
  --p: 0; // drawer-height bottom reserve (bound inline from drawer_height)
  position: relative;
  display: flex;
  justify-content: space-evenly;
  flex-wrap: wrap;
  flex-direction: row;
  box-sizing: border-box;
  width: 100%;
  min-height: 100%;
  padding: 0.5em 0 calc(30px + var(--p)) 0; // the closed drawer's handle stays clear
  margin: 0;

  &.preview { padding-top: 3.5em; } // the back bar stands over it

  & > .view {
    width: 30vw;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: flex-start;
  }

  .stream {
    width: 30vw;
    height: 22.5vw;
  }
}

.actions {
  display: flex;
  gap: 6px;
  width: 100%;
  font-size: 12px;
  & > * { flex: 1 1 0; min-width: 0; }
}

.samples {
  display: flex;
  gap: 1ch;
  width: 100%;
  height: 16px;
  margin-top: 4px;
  font-size: 11px;
  line-height: 16px;
  font-variant-numeric: tabular-nums;
  .fault {
    display: flex;
    align-items: center;
    gap: 0.5ch;
    color: var(--danger-text);
  }
}

// The rest of the window's height, whole rows.
.records {
  width: 100%;
  flex: 1 0 calc(4 * 24px);
  height: 0;
  overflow-y: scroll;
  scrollbar-width: thin;
  margin: 2px 0 0;
  font-size: 12px;
  white-space: nowrap;
  & > * {
    box-sizing: border-box;
    height: 24px;
    padding-inline: 1ch 2px;
    display: flex;
    justify-content: space-between;
    align-items: center;
    --ui-control-height: 22px;
    border-top: 1px solid var(--border);
    &:hover {
      background-color: var(--tint-1);
    }
  }
}

.finalize {
  width: 100%;
  max-height: 100%;
  overflow-y: scroll;
  display: flex;
  flex-direction: column;
  align-items: stretch;
  padding: 2em;
  gap: 2em;
  box-sizing: border-box;

  .record {
    display: flex;
    flex-direction: row;
    align-items: center;
    justify-content: space-evenly;
    flex-grow: 1;
  }

  .frame-box {
    position: relative;
    width: 30%;
    aspect-ratio: 4 / 3;
    background: var(--bg-chrome);
    outline: 1px solid var(--border-strong);

    .frame-title {
      position: absolute;
      top: -1.6em;
      left: 0;
      font-size: 0.8em;
      color: var(--text-faint);
    }
  }

  .divider {
    width: 100%;
    height: 1px;
    background-color: var(--border);
  }

  .fit-quality {
    padding: 0.4em 0;
    color: var(--text-faint);
  }

  .residual {
    align-self: center;
    color: var(--text-faint);
    white-space: nowrap;
    padding-left: 1em;
  }
}
</style>
