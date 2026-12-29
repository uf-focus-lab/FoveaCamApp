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
import { calibrateIntrinsic, MIN_SOLVE_SAMPLES, type RecordThumb } from "./contract";
import Recording from "@src/record";
import Capture from "@src/capture";
import StreamView from "@src/components/StreamView.vue";
import FrameView from "@src/components/FrameView.vue";
import NavBack from "@src/components/NavBack.vue";
import ConfigEntry from "@src/components/ConfigEntry.vue";
import CameraRole from "@src/components/CameraRole.vue";
import NoCameras from "@src/components/NoCameras.vue";
import Badge from "@src/components/Badge.vue";
import PendingWrites from "@src/components/PendingWrites.vue";
import { usePendingWrites } from "@src/components/controller-session";
import StateGlyph from "@src/components/StateGlyph.vue";
import ConfirmPopover from "@src/ui/ConfirmPopover.vue";
import RangeSlider from "@src/ui/RangeSlider.vue";
import UiButton from "@src/ui/UiButton.vue";
import UiNumberField from "@src/ui/UiNumberField.vue";
import "@src/ui/native-controls.css";
import RemoteCanvasTeleport from "@src/components/RemoteCanvasTeleport.vue";
import { makeMat } from "@lib/mat";
import { DictionaryTypeSelector } from "./dictionary-selector";
import type { PreDefinedDictionary } from "core/Vision";

const session = useSession(calibrateIntrinsic, "calibrate-intrinsic");
const { state, telemetry } = session;
// Recording context: the title-bar RecordButton + Cmd/Ctrl-R record the
// selected camera's raw sensor stream.
new Recording(session, "calibrate-intrinsic");
// Capture facade — camera-icon toggle of the shared preview window.
new Capture(session, "calibrate-intrinsic");

// Wrap a record's downscaled Mono8 preview in a Mat for FrameView.
function thumbMat(t: RecordThumb) {
  return makeMat(t.data, [t.height, t.width], 1);
}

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

watch(() => telemetry.ready, (ready) => { if (ready) void session.call("refresh", undefined); }, { immediate: true });
onUnmounted(() => {
  if (state.activeSerial) void session.call("deselect", undefined, { expected: ["not_ready"] }); // closing the app does it too
});

function degrees(rad: number): string {
  return ((rad * 180) / Math.PI).toFixed(2);
}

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
const pendingWrites = usePendingWrites();
</script>

<template>
  <NoCameras v-if="!state.activeSerial && !views.length" class="none" :disabled="!telemetry.ready" @refresh="session.call('refresh', undefined)" />
  <div v-else-if="!state.activeSerial" class="items ui-controls native-controls">
    <UiButton class="refresh" icon="refresh" title="Look for cameras again" @click="session.call('refresh', undefined)">Refresh</UiButton>
    <template v-for="v in views" :key="v.info.serial">
      <div class="list-item">
        <div class="info">
          <h3 style="margin: 0; padding: 0">
            <span style="font-weight: bold; margin-right: 1.5ch">{{ v.info.vendor }}</span>
            <span style="font-weight: normal; font-style: italic">{{ v.info.model }}</span>
          </h3>
          <div style="display: flex; gap: 1em; margin: 1em 0">
            <Badge color="#aaa">Serial {{ v.info.serial }}</Badge>
            <CameraRole v-if="v.role" :role="(v.role as any)" />
          </div>
          <template v-if="v.fov">
            <ConfigEntry style="color: var(--text)">
              Calibrated @ {{ v.calibrated_at ? new Date(v.calibrated_at).toLocaleString() : "N/A" }}
            </ConfigEntry>
            <ConfigEntry style="color: var(--text)">
              FOV: X {{ degrees(v.fov.x) }}&deg;, Y {{ degrees(v.fov.y) }}&deg;
            </ConfigEntry>
            <ConfigEntry v-if="v.rms != null" style="color: var(--text)">
              RMS: {{ v.rms.toFixed(3) }} px
            </ConfigEntry>
          </template>
          <StateGlyph v-else state="idle" title="Not calibrated" />
        </div>
        <div class="actions">
          <button
            style="--theme: #06a"
            @click="((state.method = 'CHECKER'), session.call('select', { serial: v.info.serial }))"
          >
            Calibrate (Checker)
          </button>
          <button
            style="--theme: #084"
            @click="((state.method = 'MARKER'), session.call('select', { serial: v.info.serial }))"
          >
            Calibrate (Marker)
          </button>
          <!-- Also for a record that no longer reads: `calibrated_at` without a field of view. -->
          <ConfirmPopover icon="reset" action="Delete permanently" danger :disabled="!v.fov && !v.calibrated_at" disabled-reason="Nothing to reset"
            title="Reset: permanently deletes this camera's calibration. Records shared with other cameras keep their other bindings"
            @confirm="session.call('resetCalibration', { serial: v.info.serial })" />
        </div>
      </div>
    </template>
  </div>

  <div v-else class="view ui-controls native-controls">
    <div class="left" style="flex-grow: 1; padding-top: 3em">
      <NavBack @back="session.call('deselect', undefined)">
        <span>{{ activeView?.info.vendor }} {{ activeView?.info.model }}</span>
        <CameraRole v-if="activeView?.role" :role="(activeView.role as any)" />
      </NavBack>
      <!-- Title required: FrameView hides the whole title bar (fullscreen +
           project icons) on a null title, leaving no projection affordance. -->
      <StreamView
        class="stream"
        title="Preview"
        :feed="preview"
        height="min(60vh, 80vw)"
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
      <template v-if="state.method === 'CHECKER'">
        <div class="pattern">
          <span>Pattern Size: W</span>
          <UiNumberField v-model="pattern_w" label="Pattern width, corners" :min="2" :max="999" :step="1" :digits="0" />
          <span>&times; H</span>
          <UiNumberField v-model="pattern_h" label="Pattern height, corners" :min="2" :max="999" :step="1" :digits="0" />
          <span class="corners">-&gt; {{ telemetry.detection?.points.length ?? 0 }} corners</span>
        </div>
        <RangeSlider v-model.number="pattern_size_mm" :min="1" :max="50" :step="1" style="max-width: 40ch">
          <span>Pattern Size (mm)</span>
          <span>{{ pattern_size_mm.toFixed(2) }} mm</span>
        </RangeSlider>
      </template>
      <template v-else>
        <ConfigEntry>
          <label>
            Marker Dictionary
            <DictionaryTypeSelector
              :model-value="state.dictionary as PreDefinedDictionary"
              @update:model-value="(v: PreDefinedDictionary) => (state.dictionary = v)"
            />
          </label>
        </ConfigEntry>
        <RangeSlider v-model.number="state.scale" :min="1" :max="8" :step="1" style="max-width: 40ch">
          <span>Detector Downscale</span>
          <span>1 / {{ state.scale }}</span>
        </RangeSlider>
      </template>
      <ConfigEntry>
        Calibrated At&nbsp;<span>{{ activeView?.calibrated_at ? new Date(activeView.calibrated_at).toLocaleString() : "—" }}</span>
      </ConfigEntry>
      <ConfigEntry>
        FOV&nbsp;<span>{{ activeView?.fov ? `X ${degrees(activeView.fov.x)}°, Y ${degrees(activeView.fov.y)}°` : "—" }}</span>
      </ConfigEntry>
      <ConfigEntry>
        Last Solve RMS&nbsp;<span>{{ telemetry.lastRms != null ? `${telemetry.lastRms.toFixed(3)} px` : "—" }}</span>
      </ConfigEntry>
    </div>
    <div class="right">
      <h2>Captured Records ({{ telemetry.recordCount }})</h2>
      <div class="records">
        <div
          v-for="rec in telemetry.records"
          :key="rec.id"
          class="record-chip"
          title="Click to remove"
          @click="session.call('removeRecord', { id: rec.id })"
        >
          <FrameView :mat="thumbMat(rec)" flush width="100%" />
        </div>
      </div>
      <div class="buttons">
        <span class="needed" :class="{ hidden: enough }" :title="shortfall">{{ telemetry.sampleCount }} / {{ MIN_SOLVE_SAMPLES }}</span>
        <UiButton :disabled="!telemetry.detection" @click="session.call('capture', undefined)">Capture</UiButton>
        <UiButton variant="primary" :disabled="!enough" :pending="telemetry.busy"
          :title="enough ? 'Solve and persist the intrinsic calibration' : shortfall"
          @click="session.call('calibrateNow', undefined)">Calibrate</UiButton>
        <PendingWrites class="pending" :count="pendingWrites" />
      </div>
    </div>
    <!-- CHECKER projection: white field + black squares projected onto
         the remote display so the operator has a physical board to calibrate. -->
    <RemoteCanvasTeleport v-if="state.method === 'CHECKER'">
      <rect x="-50vw" y="-50vh" width="100vw" height="100vh" fill="white" />
      <rect v-for="(p, i) in pattern" :key="i" v-bind="p" fill="black" />
    </RemoteCanvasTeleport>
  </div>
</template>

<style scoped lang="scss">
button { font: inherit; }
.none { margin: 20px; }
.hidden { visibility: hidden; }

.items {
  position: absolute;
  inset-block-start: 0;
  inset-inline: 0;
  margin-inline: auto;
  max-inline-size: 80ch;
  max-height: 100%;
  display: flex;
  flex-direction: column;
  overflow-y: auto;
  gap: 1em;
  padding: 2em;
}
.refresh { align-self: flex-end; flex: none; font-size: 0.8em; }
.pattern {
  display: flex;
  align-items: center;
  gap: 1ch;
  margin: 0.4em 0;
  white-space: nowrap;
  .number { inline-size: 8ch; }
  .corners { min-inline-size: 13ch; font-variant-numeric: tabular-nums; }
}
.list-item {
  flex: none;
  display: flex;
  flex-direction: row;
  align-items: stretch;
  gap: 2em;
  padding: 1.5em;
  outline: 1px solid var(--border-muted);
  border-radius: 1em;
  &:hover {
    outline-color: var(--accent);
    background-color: var(--tint-1);
  }
}
.info {
  flex-grow: 1;
}
.actions {
  display: flex;
  flex-direction: column;
  justify-content: center;
  align-items: stretch;
  gap: 0.5em;
  :deep(.confirm-trigger) { align-self: center; }
  & > button:not(.ui-control) {
    --theme: var(--accent);
    display: block;
    padding: 0.5em 1em;
    border-radius: 0.5em;
    &:not(:disabled) {
      cursor: pointer;
      background-color: var(--theme);
      color: var(--text);
      border: 1px solid transparent;
      &:hover {
        filter: brightness(1.2);
      }
    }
    &:disabled {
      background-color: transparent;
      color: var(--text-disabled);
      border: 1px solid var(--border-muted);
      cursor: not-allowed;
    }
  }
}

.view {
  width: 100%;
  height: 100%;
  display: flex;
  flex-direction: row;
  .left,
  .right {
    display: flex;
    flex-direction: column;
  }
  .left {
    overflow: hidden auto;
    align-items: center;
    background-color: var(--bg-chrome);
  }
  .right {
    border-left: 2px solid var(--border);
    background-color: var(--bg-app);
    width: max(30vw, 20ch);
    box-sizing: border-box;
    padding: calc(3em + 1rem) 1rem 1rem; // the back bar stands over it
    h2 {
      margin: 0 0 1rem;
      font-size: 1.4rem;
    }
    .records {
      flex-grow: 1;
      display: flex;
      flex-direction: row;
      flex-wrap: wrap;
      gap: 0.5rem;
      align-content: flex-start;
      overflow-y: auto;
    }
    .record-chip {
      inline-size: 8rem;
      padding: 0.4em;
      border-radius: 0.4em;
      background: var(--tint-2);
      cursor: pointer;
      &:hover {
        background: var(--tint-4);
      }
    }
    .buttons {
      display: grid;
      grid-template-columns: 1fr 1fr auto;
      align-items: center;
      gap: 0.4rem 0.75rem;
      margin-top: 1rem;
      .needed { grid-area: 1 / 2; text-align: center; font-size: 0.8em; color: var(--text-muted); font-variant-numeric: tabular-nums; }
      .ui-button, .pending { grid-row: 2; }
      .ui-button { font-size: 0.8em; }
    }
  }
}
</style>
