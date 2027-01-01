<!-- -------------------------------------------------
Copyright (c) 2025 Yuxuan Zhang, dev@z-yx.cc
This source code is licensed under the MIT license.
You may find the full license in project root directory.
--------------------------------------------------- -->
<!--
  Per-camera intrinsic calibration — a thin client over the `calibrate-intrinsic`
  session (checker + marker unified, `state.method` switches the detector).
  Behavior spec: docs/spec/application/calibrate-intrinsic.md.
-->
<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from "vue";
import { useSession, usePipeView } from "@lib/orchestrator/client";
import { nodeId } from "@lib/orchestrator/graph-contract";
import { calibrateIntrinsic, MIN_SOLVE_SAMPLES } from "./contract";
import Recording from "@src/record";
import Capture from "@src/capture";
import StreamView from "@src/components/StreamView.vue";
import UiCameraMark from "@src/ui/UiCameraMark.vue";
import NoCameras from "@src/components/NoCameras.vue";
import PendingWrites from "@src/components/PendingWrites.vue";
import { usePendingWrites } from "@src/components/controller-session";
import StateGlyph from "@src/components/StateGlyph.vue";
import ConfirmPopover from "@src/ui/ConfirmPopover.vue";
import RangeSlider from "@src/ui/RangeSlider.vue";
import UiButton from "@src/ui/UiButton.vue";
import UiNumberField from "@src/ui/UiNumberField.vue";
import UiPanel from "@src/ui/UiPanel.vue";
import UiRow from "@src/ui/UiRow.vue";
import UiSegmented from "@src/ui/UiSegmented.vue";
import { ROLE, type Role } from "@lib/camera-config";
import type { Status } from "@src/ui/status";
import { formatDateTime } from "@lib/format";
import "@src/ui/native-controls.css";
import RemoteCanvasTeleport from "@src/components/RemoteCanvasTeleport.vue";
import { DictionaryTypeSelector } from "./dictionary-selector";
import RecordChip from "./RecordChip.vue";
import { replaceQuestion } from "./replace-question";
import type { PreDefinedDictionary } from "core/Vision";

const session = useSession(calibrateIntrinsic, "calibrate-intrinsic");
const { state, telemetry } = session;
// Recording context: the title-bar RecordButton + Cmd/Ctrl-R record the
// selected camera's raw sensor stream.
new Recording(session, "calibrate-intrinsic");
// Capture facade — camera-icon toggle of the shared preview window.
new Capture(session, "calibrate-intrinsic");

// CHECKER projection: the physical square size is renderer-local — it scales the
// projected board only, never the corner-count math the session solves on.
const pattern_size_mm = ref(10.0);
const pattern = computed(() => {
  const mm = pattern_size_mm.value;
  const { width, height } = state.pattern_size;
  const blacks: Array<{ x: number; y: number; width: string; height: string }> = [];
  const x0 = (width + 1) * mm * -0.5;
  const y0 = (height + 1) * mm * -0.5;
  for (let y = 0; y <= height; y++)
    for (let x = 0; x <= width; x++)
      if ((x + y) % 2 === 0)
        blacks.push({ x: x0 + x * mm, y: y0 + y * mm, width: mm + "px", height: mm + "px" });
  return blacks;
});
// Raw preview off the active camera's native pipe (overlay rides telemetry).
const preview = usePipeView(() =>
  state.activeSerial ? nodeId.convert(state.activeSerial) : null,
);

const views = computed(() => Object.values(telemetry.views));
const activeView = computed(() =>
  state.activeSerial ? telemetry.views[state.activeSerial] : null,
);

let opened = false;
const roleOf = (role: string | undefined) => role as Role | undefined;
const nameOf = ({ info: { vendor, model } }: { info: { vendor: string; model: string } }) => `${vendor} ${model}`;
const open = (serial: string) => session.call("select", { serial });
const METHODS = [{ value: "CHECKER", label: "Checker", title: "Calibrate with a checkerboard" }, { value: "MARKER", label: "Marker", title: "Calibrate with a marker board" }] as const;
// The wide camera comes first: the other calibrations rest on it.
watch(views, (list) => {
  const first = list.find(({ role }) => role === "C") ?? list[0];
  if (first && !opened && !state.activeSerial) void open(first.info.serial);
  opened ||= !!first;
}, { immediate: true });

watch(() => telemetry.ready, (ready) => { if (ready) void session.call("refresh", undefined); }, { immediate: true });
onUnmounted(() => {
  if (state.activeSerial) void session.call("deselect", undefined, { expected: ["not_ready"] }); // closing the app does it too
});

function degrees(rad: number): string {
  return ((rad * 180) / Math.PI).toFixed(2);
}

type Known = { fov: { x: number; y: number } | null; rms: number | null };
const fovText = (view: Known | null) => view?.fov ? `X ${degrees(view.fov.x)}° Y ${degrees(view.fov.y)}°` : "—";
/** A good solve stays well under a pixel. */
const RMS_LIMIT_PX = 1;
function rmsOf({ rms, fov }: Known): { state: Status; title: string } {
  if (rms == null) return { state: "idle", title: fov ? "This record keeps no error" : "Not calibrated" };
  return { state: rms < RMS_LIMIT_PX ? "ok" : "warning", title: `Reprojection error of the stored solve, rms: good below ${RMS_LIMIT_PX} px` };
}
/** The last solve against the same limit as its camera's row. */
const lastRms = computed((): { state: Status; title: string } => telemetry.lastRms == null ? { state: "idle", title: "No solve yet" }
  : { state: telemetry.lastRms < RMS_LIMIT_PX ? "ok" : "warning", title: `Reprojection error of the last solve, rms: good below ${RMS_LIMIT_PX} px` });

function stroke(): number {
  return Math.max(telemetry.size.width, telemetry.size.height, 1) * 0.006;
}

// Whole-object replace — `state.pattern_size` is a single customRef, so a nested
// `.width = v` reaches neither server nor render.
const pattern_w = computed<number>({
  get: () => state.pattern_size.width,
  set: (v) => (state.pattern_size = { ...state.pattern_size, width: v }),
});
const pattern_h = computed<number>({
  get: () => state.pattern_size.height,
  set: (v) => (state.pattern_size = { ...state.pattern_size, height: v }),
});
/** Fewer views solve to plausible garbage. */
const enough = computed(() => telemetry.sampleCount >= MIN_SOLVE_SAMPLES);
const shortfall = computed(() => `Need ${MIN_SOLVE_SAMPLES} samples (${telemetry.sampleCount} captured)`);
/** A calibration in force is not written over in one press. */
const replaces = computed(() => replaceQuestion(activeView.value));
const calibrateTitle = computed(() => !enough.value ? shortfall.value : `Solve and save the intrinsic calibration${replaces.value ? " · asks first, one is in force" : ""}`);
const calibrate = () => session.call("calibrateNow", undefined);
const pendingWrites = usePendingWrites();
</script>

<template>
  <NoCameras v-if="!state.activeSerial && !views.length" :disabled="!telemetry.ready" @refresh="session.call('refresh', undefined)" />
  <div v-else class="view ui-controls native-controls">
    <div class="picture">
      <StreamView
        class="stream"
        :title="activeView ? nameOf(activeView) : 'Preview'"
        :feed="preview"
        :footnote="`Detector @ ${telemetry.detectRate.toFixed(1)} Hz`"
      >
        <circle
          v-for="(p, i) in telemetry.detection?.points ?? []"
          :key="i"
          :cx="p.x"
          :cy="p.y"
          :r="stroke()"
          fill="#0f0"
          stroke="white"
          :stroke-width="stroke() * 0.3"
        />
      </StreamView>
    </div>
    <div class="side">
      <UiPanel class="cameras" title="Cameras" line>
        <template #head>
          <UiButton class="refresh" variant="quiet" icon="refresh" title="Look for cameras again" aria-label="Look for cameras again" @click="session.call('refresh', undefined)" />
        </template>
        <section v-for="v in views" :key="v.info.serial" class="camera" :class="{ active: v.info.serial === state.activeSerial }" :aria-label="`Camera ${v.info.serial}`">
          <button type="button" class="pick" :aria-pressed="v.info.serial === state.activeSerial" :title="`${nameOf(v)} · serial ${v.info.serial}`"
            @click="v.info.serial === state.activeSerial || open(v.info.serial)">
            <UiCameraMark boxed :role="roleOf(v.role)" />
            <span>{{ v.info.serial }}</span>
            <span class="rms" :class="rmsOf(v).state" :title="rmsOf(v).title"><small>RMS</small>{{ v.rms == null ? "—" : `${v.rms.toFixed(3)} px` }}<StateGlyph :state="rmsOf(v).state" :title="rmsOf(v).title" :size="12" /></span>
            <span class="facts"><span title="Field of view">{{ fovText(v) }}</span><span :title="`Calibrated at ${formatDateTime(v.calibrated_at)}`">{{ formatDateTime(v.calibrated_at).split(" ")[0] }}</span></span>
          </button>
          <!-- Also for a record that no longer reads: `calibrated_at` without a field of view. -->
          <ConfirmPopover icon="trash" action="Delete permanently" danger :disabled="!v.fov && !v.calibrated_at" disabled-reason="No calibration to delete"
            title="Delete this camera's calibration for good · a record shared with other cameras stays for them"
            @confirm="session.call('resetCalibration', { serial: v.info.serial })" />
        </section>
      </UiPanel>
      <UiPanel line>
        <UiRow label="Target"><UiSegmented v-model="state.method" label="Calibration target" :options="METHODS" /></UiRow>
        <template v-if="state.method === 'CHECKER'">
          <UiRow label="Pattern" title="Corners across and down">
            <UiNumberField v-model="pattern_w" label="Pattern width, corners" :min="2" :max="999" :step="1" :digits="0" />
            <span>&times;</span>
            <UiNumberField v-model="pattern_h" label="Pattern height, corners" :min="2" :max="999" :step="1" :digits="0" />
          </UiRow>
          <RangeSlider v-model="pattern_size_mm" label="Square" unit="mm" :digits="2" editable title="Side of a projected square" :min="1" :max="50" :step="1" />
          <UiRow label="Corners"><template #value>{{ telemetry.detection?.points.length ?? 0 }}</template></UiRow>
        </template>
        <template v-else>
          <UiRow label="Dictionary" title="Marker dictionary">
            <DictionaryTypeSelector
              aria-label="Marker Dictionary"
              :model-value="state.dictionary as PreDefinedDictionary"
              @update:model-value="(v: PreDefinedDictionary) => (state.dictionary = v)"
            />
          </UiRow>
          <RangeSlider v-model.number="state.scale" :min="1" :max="8" :step="1" title="The detector works on a picture this many times smaller">
            <span>Downscale</span>
            <span>1 / {{ state.scale }}</span>
          </RangeSlider>
        </template>
        <UiRow label="Last RMS" title="Error of the last solve"><template #value><span class="rms last" :class="lastRms.state" :title="lastRms.title">{{ telemetry.lastRms != null ? telemetry.lastRms.toFixed(3) : "—" }}
          <small>/ {{ RMS_LIMIT_PX }} px</small><StateGlyph :state="lastRms.state" :title="lastRms.title" :size="12" /></span></template></UiRow>
      </UiPanel>
      <UiPanel class="samples" :title="`Samples ${telemetry.recordCount}`">
        <div class="records">
          <RecordChip v-for="rec in telemetry.records" :key="rec.id" :record="rec" :session="session" />
        </div>
        <div class="buttons">
          <span class="needed" :class="{ hidden: enough }" :title="shortfall">{{ telemetry.sampleCount }} / {{ MIN_SOLVE_SAMPLES }}</span>
          <UiButton :disabled="!telemetry.detection" :title="telemetry.detection ? 'Keep this view as a sample' : 'No pattern in view'" @click="session.call('capture', undefined)">Capture</UiButton>
          <ConfirmPopover v-if="replaces" icon="check" :action="replaces" danger :disabled="!enough || telemetry.busy" :title="calibrateTitle" @confirm="calibrate">
            <UiButton class="calibrate" inert variant="primary" :disabled="!enough" :pending="telemetry.busy">Calibrate</UiButton>
          </ConfirmPopover>
          <UiButton v-else class="calibrate" variant="primary" :disabled="!enough" :pending="telemetry.busy" :title="calibrateTitle" @click="calibrate">Calibrate</UiButton>
          <PendingWrites class="pending" :count="pendingWrites" />
        </div>
      </UiPanel>
    </div>
    <!-- CHECKER projection: white field + black squares projected onto
         the remote display so the operator has a physical board to calibrate. -->
    <RemoteCanvasTeleport v-if="state.method === 'CHECKER'">
      <rect x="-50vw" y="-50vh" width="100vw" height="100vh" fill="white" />
      <rect v-for="(p, i) in pattern" :key="i" v-bind="p" fill="black" />
    </RemoteCanvasTeleport>
  </div>
</template>

<style scoped>
.hidden { visibility: hidden; }

/* A name and its values stay within one glance, two buttons at their widest; the pictures take the rest. */
.cameras > :deep(*), .buttons { inline-size: 100%; max-inline-size: calc(var(--w-slider) + var(--w-slider)); }
.refresh { margin-inline-start: auto; }
.camera { display: flex; align-items: center; border-inline-start: 2px solid transparent; }
.camera:not(.active, :hover, :focus-within) { --ui-danger: var(--text-muted); }
.camera:hover { background: var(--tint-1); }
.camera.active { border-color: var(--text-strong); background: var(--tint-2); }
.pick { flex: 1; min-inline-size: 0; display: grid; grid-template-columns: auto auto 1fr; align-items: center; gap: 0 var(--sp-6); padding: var(--sp-2) var(--sp-6);
  border: 0; background: none; color: inherit; font: inherit; text-align: start; font-variant-numeric: tabular-nums; cursor: pointer; }
.pick:focus-visible { outline: 1px solid var(--accent-bright); }
.rms { justify-self: end; display: flex; align-items: center; gap: var(--sp-4); }
.rms small { color: var(--text-muted); font-size: var(--fs-label); }
.rms.last { inline-size: max-content; }
.rms.warning { color: var(--warn); }
.facts { grid-column: 1 / -1; display: flex; justify-content: space-between; color: var(--text-muted); font-size: var(--fs-label); line-height: var(--h-row); white-space: nowrap; }

/* The picture, as large as fits, and beside it the cameras, the settings and the samples. */
.view {
  box-sizing: border-box;
  display: grid;
  --stream: calc((var(--page-height) - 2 * var(--sp-8) - 2 * var(--h-caption)) * 4 / 3);
  /* The side takes what the picture leaves. */
  grid-template-columns: minmax(0, calc(var(--stream) + 2 * var(--sp-8))) minmax(calc(var(--w-slider) + 2 * var(--sp-8)), 1fr);
  block-size: var(--page-height);
}
.picture { display: grid; place-items: start center; padding-inline: var(--sp-8); padding-block-start: var(--sp-8); }
.stream {
  inline-size: min(100%, var(--stream));
  min-inline-size: var(--w-picture-min);
  aspect-ratio: 4 / 3;
}
.side { --row-max: none; display: flex; flex-direction: column; min-block-size: 0; border-inline-start: 1px solid var(--border); }
.samples { flex: 1; min-block-size: 0; }
.records {
  flex: 1;
  min-block-size: 0;
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: var(--sp-4);
  align-content: start;
  overflow-y: auto;
}
.buttons { position: relative; display: grid; grid-template-columns: 1fr 1fr; align-items: center; gap: var(--sp-2) var(--sp-4); }
.buttons > .pending { position: absolute; inset: auto var(--sp-4) 0 auto; block-size: var(--h-control); }
.calibrate { inline-size: 100%; }
.needed { grid-area: 1 / 2; color: var(--text-muted); font-size: var(--fs-label); font-variant-numeric: tabular-nums; text-align: center; }
.buttons > :not(.needed) { grid-row: 2; }
</style>
