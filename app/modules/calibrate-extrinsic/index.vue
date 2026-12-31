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
import "@src/layouts/camera-row.css";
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
import MarkerSliders from "./MarkerSliders.vue";
import { blocks, gridDone, inWords, platformOf } from "./sequence-view";
import MarkerTargetInputs from "@src/components/MarkerTargetInputs.vue";
import Line2D from "@src/components/Line2D.vue";
import NavBack from "@src/components/NavBack.vue";
import RemoteCanvasTeleport from "@src/components/RemoteCanvasTeleport.vue";
import Marker from "@src/graphics/Marker.vue";
import CrossHair from "@src/graphics/CrossHair.vue";
import FrameCursor from "@src/components/FrameCursor.vue";
import RangeSlider from "@src/ui/RangeSlider.vue";
import ConfirmPopover from "@src/ui/ConfirmPopover.vue";
import UiButton from "@src/ui/UiButton.vue";
import UiIcon from "@src/ui/UiIcon.vue";

const app_config = await useAppConfig();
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

/** The step the procedure is at: the one blue button. */
const fitNext = computed(() => gridDone(telemetry.sequence) && !blocked.value.samples && telemetry.records.length > 0);

/** A halt is named over the pad, where there is one to name it on. */
const captionOf = (eye: "L" | "R") => {
  const status = statusOver(telemetry.motion_status, eye);
  return status?.kind === "halted" && !padBlock.value ? { ...status, text: "" } : status;
};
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
const angle = (radians: number) => `${degrees(radians).toFixed(2)}°`;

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
const fitTooFew = computed(() => !!telemetry.fin && telemetry.fin.samples < telemetry.fin.minSamples);
</script>

<template>
  <template v-if="state.step === 'CAL'">
    <div class="camera-row cameras">
      <div class="view">
        <StreamView class="stream" :title="ROLE.L" :feed="frameL" :theme="THEME.L">
          <template #title><FollowTag :status="captionOf('L')" @follow="session.call('follow', undefined)" /></template>
          <MarkerDetection
            v-if="telemetry.detection.L"
            :points="telemetry.detection.L.points"
            :id="state.targetId.L"
            :color="THEME.L"
          />
          <CalibrationMarks v-if="overlayFor('L')" :dataset="overlayFor('L')!" :computed="!!overlayRecord?.inner.computed" />
        </StreamView>
        <MarkerTargetInputs class="marker" :session="session" role="L" :detected="!!telemetry.detection.L" />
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
        <MarkerTargetInputs class="marker" :session="session" role="C" :detected="!!telemetry.detection.C" />
        <div class="actions ui-controls native-controls">
          <UiButton :variant="fitNext ? 'default' : 'primary'" :disabled="!!blocked.capture" :title="blocked.capture ?? 'Capture a sample'" @click="capture">Capture</UiButton>
          <UiButton :variant="fitNext ? 'primary' : 'default'" :disabled="!!blocked.samples || !telemetry.records.length"
            :title="blocked.samples ?? (telemetry.records.length ? 'Fit the samples' : 'No samples yet')" @click="session.call('finalize', undefined)">Finalize</UiButton>
        </div>
        <PlatformStrip :session="session" :platform="platform" :blocks="blocked" />
        <MarkerSliders>
          <!-- The session restarts the servo debounced. -->
          <RangeSlider v-model="state.servoGain" label="Servo gain" :digits="0" editable :min="1" :max="64" :neutral="16" :step="1" />
        </MarkerSliders>
        <div class="samples ui-controls native-controls">
          <span>Samples {{ telemetry.records.length }}</span>
          <span v-if="captureFault" class="fault" role="alert" :title="inWords(captureFault).title">
            <StateGlyph state="fault" :size="12" :title="inWords(captureFault).title" /><span>{{ inWords(captureFault).text.replace(/^The marker is /, "") }}</span>
          </span>
          <span class="clear"><ConfirmPopover class="ui-small" icon="trash" action="Delete all samples" danger :disabled="!!blocked.samples || !telemetry.records.length"
            :disabled-reason="blocked.samples ?? 'No samples yet'" @confirm="session.call('clearRecords', undefined)" /></span>
        </div>
        <div class="list"><div class="records">
          <div
            v-for="[index, record] in [...telemetry.records.entries()].reverse()"
            :key="index"
            @mouseenter="hover_record = index"
            @mouseleave="hover_record = null"
          >
            <span class="index">{{ index + 1 }}</span>
            <span>X</span><span class="angle">{{ angle(record.C.angle.x) }}</span>
            <span>Y</span><span class="angle">{{ angle(record.C.angle.y) }}</span>
            <button type="button" class="delete" :disabled="!!blocked.samples" :title="blocked.samples ?? `Delete sample ${index + 1}`"
              :aria-label="`Delete sample ${index + 1}`" @click="session.call('removeRecord', { index })"><UiIcon name="close" :size="10" /></button>
          </div>
        </div></div>
      </div>
      <div class="view">
        <StreamView class="stream" :title="ROLE.R" :feed="frameR" :theme="THEME.R">
          <template #title><FollowTag :status="captionOf('R')" @follow="session.call('follow', undefined)" /></template>
          <MarkerDetection
            v-if="telemetry.detection.R"
            :points="telemetry.detection.R.points"
            :id="state.targetId.R"
            :color="THEME.R"
          />
          <CalibrationMarks v-if="overlayFor('R')" :dataset="overlayFor('R')!" :computed="!!overlayRecord?.inner.computed" />
        </StreamView>
        <MarkerTargetInputs class="marker" :session="session" role="R" :detected="!!telemetry.detection.R" />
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
    <RemoteCanvasTeleport>
      <CrossHair :cx="baseline / 2 + marker_size" :cy="center_marker_size" weight="2" />
      <Marker :id="state.targetId.L" :size="marker_size" :cx="-baseline / 2" />
      <Marker :id="state.targetId.R" :size="marker_size" :cx="baseline / 2" />
      <Marker :id="state.targetId.C" :size="center_marker_size" />
    </RemoteCanvasTeleport>
  </template>

  <div v-else-if="state.step === 'FIN'" class="finalize">
    <!-- Fit-quality header: pose count against the fit-gate
         minimum + per-eye RMS residuals of the fit that just ran. -->
    <div class="fit-quality monospace" v-if="telemetry.fin">
      <StateGlyph :state="fitTooFew ? 'fault' : 'ok'" :title="fitTooFew ? 'Too few poses for a fit: capture more' : 'Enough poses for a fit'" />
      <span title="Poses captured / least for a fit">{{ telemetry.fin.samples }} / {{ telemetry.fin.minSamples }} poses</span>
      <span v-if="!fitTooFew && telemetry.fin.rmsL !== null && telemetry.fin.rmsR !== null">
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
        <div class="residual monospace">
          <template v-if="telemetry.fin?.residuals[i]?.L != null">
            ΔL {{ telemetry.fin.residuals[i].L!.toFixed(3) }} V
          </template>
          <template v-if="telemetry.fin?.residuals[i]?.R != null">
            · ΔR {{ telemetry.fin.residuals[i].R!.toFixed(3) }} V
          </template>
        </div>
      </div>
    </template>
    <NavBack title="Back to Calibration" @back="session.call('setStep', { step: 'CAL' })">
      <div class="spring"></div>
      <UiButton :disabled="!telemetry.finalized" @click="session.call('setStep', { step: 'PRV' })">Preview Results</UiButton>
      <!-- Never saveable without a successful fit over captured
           records (the session gates the command identically). -->
      <UiButton variant="primary" :disabled="!telemetry.finalized || telemetry.records.length === 0" @click="session.call('confirm', undefined)">Confirm and Save</UiButton>
      <PendingWrites :count="pendingWrites" />
    </NavBack>
  </div>

  <div v-else-if="state.step === 'PRV'" class="camera-row cameras preview">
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
    <NavBack title="Back to Summarize" @back="session.call('setStep', { step: 'FIN' })">
      <div class="spring"></div>
      <UiButton variant="primary" :disabled="telemetry.saved" @click="session.call('confirm', undefined)">Confirm and Save</UiButton>
      <PendingWrites :count="pendingWrites" />
    </NavBack>
  </div>
</template>

<style scoped lang="scss">
.cameras {
  --top: var(--sp-8);
  --pad-column: calc(var(--top) + var(--h-caption) + var(--h-control) + 2 * var(--sp-4) + var(--sp-8));
  --picture-column: var(--pad-column);
  --beneath: .66;
  align-items: stretch;
  min-block-size: 100%;
  padding-block: var(--top) var(--sp-8);

  // The back bar stands over it.
  &.preview { --top: calc(var(--h-control) + 2 * var(--sp-4) + 1px + var(--sp-8)); }
}

.marker { inline-size: 100%; margin-block: var(--sp-4); }
.actions {
  display: flex;
  gap: var(--sp-4);
  inline-size: 100%;
  & > * { flex: 1 1 0; min-inline-size: 0; }
}

.samples {
  display: flex;
  align-items: center;
  gap: var(--sp-6);
  inline-size: 100%;
  block-size: var(--h-control);
  margin-block-start: var(--sp-4);
  font-size: var(--fs-label);
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
  .fault { display: flex; align-items: center; gap: var(--sp-4); min-inline-size: 0; color: var(--danger-text); }
  .fault > span:last-child { max-block-size: 100%; overflow: hidden; line-height: 1; white-space: normal; }
  .clear { flex: none; margin-inline-start: auto; }
}

// The rest of the window's height in whole rows, at least five; the newest is first.
.list { inline-size: 100%; flex: 1 0 calc(5 * var(--h-table-row)); container-type: size; }
.records {
  max-block-size: round(down, 100cqb, var(--h-table-row));
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(calc(var(--w-slider-min) + var(--sp-8)), 1fr));
  column-gap: var(--sp-12);
  overflow-y: scroll;
  scrollbar-width: thin;
  font-size: var(--fs-label);
  line-height: var(--h-table-row);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  & > * {
    display: grid;
    grid-template-columns: 3ch 1ch 7ch 1ch 7ch 1fr;
    column-gap: var(--sp-4);
    block-size: var(--h-table-row);
    &:hover { background-color: var(--tint-1); }
  }
  span { color: var(--text-muted); }
  .index, .angle { text-align: end; }
  .angle { color: var(--text); }
  .delete { justify-self: end; display: grid; place-items: center; block-size: var(--h-table-row); padding: 0 var(--sp-2); border: 0; background: none; color: var(--text-muted); cursor: pointer; opacity: 0; }
  .delete:hover { color: var(--text); }
  .delete:disabled { visibility: hidden; }
  :hover > .delete, .delete:focus-visible { opacity: 1; }
}

.spring { flex: 1; }
.finalize {
  box-sizing: border-box;
  inline-size: 100%;
  max-block-size: 100%;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: var(--sp-8);
  padding: var(--sp-8);
  &::before { content: ""; flex: none; block-size: calc(var(--h-control) + var(--sp-4)); } // the back bar

  .record {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr)) 26ch;
    align-items: center;
    grid-template-rows: var(--h-caption) auto; // the titles hang over the frames
    column-gap: var(--sp-8);
    & > * { grid-row: 2; }
  }

  .frame-box {
    position: relative;
    aspect-ratio: 4 / 3;
    background: var(--bg-chrome);
    outline: 1px solid var(--border-strong);

    .frame-title {
      position: absolute;
      bottom: 100%;
      font-size: var(--fs-label);
      line-height: var(--h-caption);
      color: var(--text-muted);
    }
  }

  .divider { border-block-start: 1px solid var(--border); }

  .fit-quality { display: flex; align-items: center; gap: var(--sp-6); }
  .fit-quality, .residual { color: var(--text-muted); font-size: var(--fs-body); font-variant-numeric: tabular-nums; white-space: nowrap; }
}
</style>
