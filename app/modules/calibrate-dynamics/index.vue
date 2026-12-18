<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed, reactive, ref, watch } from "vue";
import "@src/ui/native-controls.css";
import { usePipeFrame, useSession } from "@lib/orchestrator/client";
import { nodeId } from "@lib/orchestrator/graph-contract";
import StreamView from "@src/components/StreamView.vue";
import ProfileMark from "@src/components/ProfileMark.vue";
import StateGlyph from "@src/components/StateGlyph.vue";
import { useControllerGrant } from "@src/components/controller-session";
import { profileMarkTitle } from "@src/components/controller-status";
import type { Status } from "@src/ui/status";
import UiButton from "@src/ui/UiButton.vue";
import UiNumberField from "@src/ui/UiNumberField.vue";
import UiToggle from "@src/ui/UiToggle.vue";
import OfflineAnalysis from "./OfflineAnalysis.vue";
import SweepImages from "./SweepImages.vue";
import StudyPlan from "./StudyPlan.vue";
import ResponseFigures from "./ResponseFigures.vue";
import MirrorRecords from "./MirrorRecords.vue";
import { calibrateDynamics } from "./contract";
import { FLASHES_PER_BLOCK, LIVE_EYES, MAX_AMPLITUDE_V, measurementEyes, RINGS_PER_BLOCK, type LiveEye, type LiveSettings } from "./study";

const session = useSession(calibrateDynamics, "calibrate-dynamics");
const { telemetry } = session;
const mode = ref<"live" | "offline">("live");
const settings = reactive<LiveSettings>({ study: "response", autoAlign: true, hz: 1000, dutyPct: 1, thresholdPct: 12, amplitudeV: 0.5, gainDb: 0, eye: "both" });
const eyes = [{ id: "both", label: "Both" }, { id: "L", label: "Left" }, { id: "R", label: "Right" }] as const;
const settingsFields = [
  { key: "hz", caption: "PWM frequency", min: 200, max: 2000, step: 10, digits: 1, unit: "Hz" },
  { key: "dutyPct", caption: "Duty cycle", min: 0.1, max: 10, step: 0.1, digits: 2, unit: "%" },
  { key: "thresholdPct", caption: "Threshold", min: 0.1, max: 99, step: 1, digits: 1, unit: "%" },
  { key: "gainDb", caption: "Camera gain", min: 0, max: 30, step: 1, digits: 1, unit: "dB" },
  { key: "amplitudeV", caption: "Drive amplitude", min: 0.05, max: MAX_AMPLITUDE_V, step: 0.05, digits: 2, unit: "V" },
] as const;
const pending = ref("");
const commandError = ref("");
const phase = computed(() => telemetry.phase);
const active = computed(() => phase.value !== "idle" && phase.value !== "fault");
const setup = ref(false);
const displayedSettings = computed(() => active.value ? telemetry.settings ?? settings :
  !setup.value && result.value ? result.value.settings : settings);
const measurementEye = computed(() => displayedSettings.value.eye ?? "both");
const measuredEyes = computed(() => measurementEyes(measurementEye.value));
const result = computed(() => telemetry.result);
const hasData = computed(() => !!telemetry.progress || !!result.value || !!telemetry.tones.length);
const showPlots = computed(() => phase.value === "scanning" || (!setup.value && hasData.value));
const study = computed(() => displayedSettings.value.study ?? "response");
const block = ref(0);
watch(() => telemetry.preparedAt, () => { block.value = 0; setup.value = false; });
const latest = computed(() => telemetry.progress?.block ?? 0);
const plotEyes = computed(() => result.value ? measurementEyes(result.value.settings.eye) : measuredEyes.value);
const showViews = computed(() => phase.value === "preparing" || phase.value === "aligning" || phase.value === "preview");
const canStart = computed(() => phase.value === "preview" && measuredEyes.value.every(eye => telemetry.sights[eye]?.ready));
const autoAlign = computed(() => displayedSettings.value.autoAlign !== false);
const guideInset = computed(() => autoAlign.value ? 0.45 : 0.15);
function sightMessage(eye: LiveEye) {
  const sight = telemetry.sights[eye];
  if (!sight) return "Waiting for a frame";
  if (phase.value === "aligning" && sight.spot && !sight.spot.rejection)
    return `LED offset · ${(sight.spot.x - sight.width / 2).toFixed(1)}, ${(sight.spot.y - sight.height / 2).toFixed(1)} px`;
  return sight.message;
}
const views = { L: "Left fovea", R: "Right fovea", C: "Wide camera" };
const preview = (eye: LiveEye | "C") => usePipeFrame(() => {
  const serial = telemetry.rig?.cameraSerials[eye];
  return showViews.value && serial ? nodeId.convert(serial) : null;
});
const payloads = reactive({ C: preview("C"), L: preview("L"), R: preview("R") });
const progress = computed(() => telemetry.progress);
const count = computed(() => progress.value?.blocks ?? telemetry.blocks.length);
const goal = computed(() => progress.value?.kind === "ring" ? RINGS_PER_BLOCK : FLASHES_PER_BLOCK);
const done = (eye: LiveEye) => Math.min(goal.value, progress.value?.[progress.value.kind === "ring" ? "rings" : "flashes"][eye] ?? 0);
const stage = computed(() => showPlots.value ? active.value ? "Scan" : "Review" :
  phase.value === "preview" ? "Check" : "Align");

const saving = ref(false);
const saveError = ref("");
async function save() {
  const current = result.value;
  if (!current) return;
  saving.value = true;
  saveError.value = "";
  try {
    await session.call("save", { eyes: [...measurementEyes(current.settings.eye)] });
  } catch (error) {
    saveError.value = error instanceof Error ? error.message : String(error);
  } finally {
    saving.value = false;
  }
}

async function control(command: "prepare" | "start" | "stop") {
  pending.value = command;
  commandError.value = "";
  try {
    if (command === "prepare") await session.call("prepare", { ...settings });
    else await session.call(command, undefined);
  } catch (error) {
    commandError.value = error instanceof Error ? error.message : String(error);
  } finally {
    pending.value = "";
  }
}

const grant = useControllerGrant();
const BASELINE_ONLY = "Mirror Dynamics measures only under the baseline profile";
const profileRequirement = computed<{ state: Status; title: string }>(() => {
  const profile = telemetry.rig?.profile ?? null;
  const base = profileMarkTitle(grant.value) + " · " + BASELINE_ONLY;
  if (profile === "baseline") return { state: "ok", title: base };
  if (profile === "lifted") return { state: "warning", title: base };
  if (active.value) return { state: "pending", title: "Baseline requested · " + BASELINE_ONLY };
  return { state: "idle", title: base };
});
const statusLine = computed(() => {
  if (commandError.value || phase.value === "fault") return { text: commandError.value || telemetry.message, error: true };
  if (result.value?.status === "rejected") return { text: telemetry.message, error: true };
  return { text: telemetry.message, error: false };
});
const alignTitle = computed(() =>
  (autoAlign.value
    ? "The wide camera finds a single diffuse LED and the mirrors center it in the selected foveas"
    : "Holds the mirrors at neutral; center the LED in each selected fovea")
  + (result.value ? " · replaces the previous run" : ""));

function exportDraft() {
  const draft = result.value;
  if (!draft) return;
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([JSON.stringify(draft, null, 2)], { type: "application/json" }));
  const side = draft.settings.eye && draft.settings.eye !== "both" ? "-" + draft.settings.eye : "";
  link.download = "mirror-dynamics-" + draft.status + "-" + draft.rig.controllerSerial + side + ".json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}
</script>

<template>
  <section class="mirror-workbench native-controls ui-controls">
    <nav class="modes" aria-label="Measurement source">
      <UiButton :pressed="mode === 'live'" @click="mode = 'live'">Live calibration</UiButton>
      <UiButton :pressed="mode === 'offline'" :disabled="active || !!pending"
        @click="mode = 'offline'">Recording and demo</UiButton>
      <div v-if="mode === 'live'" class="studies" role="group" aria-label="Calibration study">
        <UiButton :pressed="study === 'response'" :disabled="active || showPlots || !!pending"
          @click="settings.study = 'response'">Frequency response</UiButton>
        <UiButton :pressed="study === 'quick'" :disabled="active || showPlots || !!pending"
          @click="settings.study = 'quick'">Quick</UiButton>
      </div>
      <span v-if="mode === 'live'" class="profile" :title="profileRequirement.title">
        <ProfileMark :grant="grant" /><StateGlyph :state="profileRequirement.state" :title="profileRequirement.title" />
      </span>
      <ol v-if="mode === 'live'" class="steps" aria-label="Calibration steps">
        <li v-for="name in ['Align', 'Check', 'Scan', 'Review']" :key="name"
          :aria-current="name === stage ? 'step' : undefined">{{ name }}</li>
      </ol>
    </nav>
    <OfflineAnalysis v-show="mode === 'offline'" class="offline" />
    <main v-if="mode === 'live'" class="live">
      <section v-if="!showPlots" class="settings" aria-label="Live calibration settings">
        <div class="field">
          <span>Measure</span>
          <div class="eyes" role="group" aria-label="Foveas to measure">
            <UiButton v-for="eye in eyes" :key="eye.id" :pressed="measurementEye === eye.id" :disabled="active || !!pending"
              @click="settings.eye = eye.id">{{ eye.label }}</UiButton>
          </div>
        </div>
        <label v-for="field in settingsFields" :key="field.key" class="field">
          {{ field.caption }}
          <UiNumberField :model-value="displayedSettings[field.key]" :label="field.caption" :min="field.min"
            :max="field.max" :step="field.step" :digits="field.digits" :unit="field.unit" :disabled="active || !!pending"
            @update:model-value="settings[field.key] = $event" />
        </label>
        <label class="field">Auto-align
          <UiToggle :model-value="autoAlign" label="Auto-align using the wide camera" :disabled="active || !!pending"
            @update:model-value="settings.autoAlign = $event" />
        </label>
      </section>
      <div class="actions">
        <UiButton v-if="hasData && !active" :title="showPlots ? 'Alignment replaces this run; export it first to keep it' : undefined"
          @click="setup = !setup">
          {{ showPlots ? 'New setup' : 'Review last run' }}
        </UiButton>
        <UiButton v-if="!active && !showPlots" variant="primary" :pending="pending === 'prepare'" :disabled="phase === 'fault'"
          :title="alignTitle" @click="control('prepare')">{{ autoAlign ? (telemetry.message && !result ? 'Retry alignment' : 'Align') : 'Open manual preview' }}</UiButton>
        <UiButton v-if="phase === 'preview'" variant="primary" :disabled="!canStart || !!pending" :pending="pending === 'start'"
          :title="canStart ? 'Keep the rig and LED still during the scan' : 'Waits for LED ready in every selected view'"
          @click="control('start')">Start calibration</UiButton>
        <UiButton v-if="active" variant="danger" :disabled="phase === 'restoring'" :pending="pending === 'stop'"
          title="Stops the drive and restores the camera settings" @click="control('stop')">Stop and restore rig</UiButton>
        <p :class="{ error: statusLine.error }" :role="statusLine.error ? 'alert' : 'status'">{{ statusLine.text }}</p>
        <UiButton v-if="result" icon="file-export" @click="exportDraft">
          {{ result.status === 'draft' ? 'Export draft and observations' : 'Export rejected observations' }}
        </UiButton>
      </div>
      <MirrorRecords :stored="telemetry.stored" :result="result" :saved="telemetry.saved" :saving="saving" :error="saveError"
        @save="save" />
      <section v-if="showViews" class="previews" aria-label="LED alignment">
        <article class="preview wide">
          <header><strong>{{ views.C }}</strong><span>{{ telemetry.rig?.cameraSerials.C }}</span></header>
          <StreamView class="preview-image" :payload="payloads.C" :projectable="false" theme="var(--role-c)">
            <g v-if="telemetry.wideSpot" class="guide-overlay">
              <circle :cx="telemetry.wideSpot.x" :cy="telemetry.wideSpot.y" :r="telemetry.wideSpot.width / 42" />
            </g>
          </StreamView>
          <p v-if="telemetry.wideSpot" class="ready">LED located · {{ telemetry.wideSpot.x.toFixed(1) }}, {{ telemetry.wideSpot.y.toFixed(1) }} px</p>
          <p v-else>{{ autoAlign ? 'Looking for the LED' : 'Manual alignment' }}</p>
        </article>
        <article v-for="eye in LIVE_EYES" :key="eye" class="preview" :aria-label="views[eye] + ' preview'">
          <header>
            <strong>{{ views[eye] }}</strong>
            <span>{{ measuredEyes.includes(eye) ? telemetry.rig?.cameraSerials[eye] : 'Preview only' }}</span>
          </header>
          <StreamView class="preview-image" :payload="payloads[eye]" :projectable="false" :theme="eye === 'L' ? 'var(--role-l)' : 'var(--role-r)'">
            <g v-if="telemetry.sights[eye]" class="guide-overlay">
              <rect :x="telemetry.sights[eye]!.width * guideInset" :y="telemetry.sights[eye]!.height * guideInset"
                :width="telemetry.sights[eye]!.width * (1 - 2 * guideInset)" :height="telemetry.sights[eye]!.height * (1 - 2 * guideInset)" />
              <circle v-if="telemetry.sights[eye]!.spot" :cx="telemetry.sights[eye]!.spot!.x"
                :cy="telemetry.sights[eye]!.spot!.y" :r="telemetry.sights[eye]!.width / 48" />
            </g>
          </StreamView>
          <p :class="{ ready: phase === 'preview' && telemetry.sights[eye]?.ready }">{{ sightMessage(eye) }}</p>
          <p v-if="telemetry.center" class="detail">
            X {{ telemetry.center[eye === 'L' ? 'left' : 'right'].x.toFixed(2) }} V ·
            Y {{ telemetry.center[eye === 'L' ? 'left' : 'right'].y.toFixed(2) }} V
          </p>
        </article>
      </section>
      <template v-else-if="showPlots">
        <section v-if="!result" class="progress" aria-label="Acquisition progress">
          <div class="counts">
            <strong>{{ telemetry.blocks[latest]?.frequencyHz ?? '—' }} Hz {{ telemetry.blocks[latest]?.axis.toUpperCase() }}
              · {{ latest + 1 }} / {{ count }}</strong>
            <span v-for="eye in plotEyes" :key="eye" :title="progress?.kind === 'ring' ? 'Long ring exposures' : 'Timed flashes'">
              {{ eye }} {{ progress?.kind === 'ring' ? '◯' : '•' }} {{ done(eye) }} / {{ goal }}</span>
          </div>
          <progress :value="latest + (plotEyes.reduce((n, eye) => n + done(eye), 0) / (goal * plotEyes.length) || 0)" :max="count"
            aria-label="Study progress" />
          <p class="warning" :title="progress?.lastRejection">{{ progress?.lastRejection ?? '' }}</p>
        </section>
        <div class="review">
          <SweepImages :key="telemetry.preparedAt" v-model="block" :session="session" :eyes="plotEyes"
            :scanning="phase === 'scanning'" :latest="latest" />
          <div class="figures">
            <ResponseFigures :eyes="plotEyes" :tones="result?.tones ?? telemetry.tones" :result="result" />
          </div>
        </div>
      </template>
      <StudyPlan v-else :settings="settings" />
    </main>
  </section>
</template>

<style scoped>
.mirror-workbench { display: flex; flex-direction: column; height: 100%; min-height: 0; --ui-control-height: 28px; }
.offline { flex: 1; min-height: 0; overflow: auto; }
.modes, .studies, .actions, .steps, .eyes, .counts { display: flex; align-items: center; gap: 6px; }
.profile { display: inline-flex; align-items: center; justify-content: center; gap: 4px; inline-size: 3em; }
.studies { margin-left: 10px; border-left: 1px solid var(--border-strong); padding-left: 14px; }
.modes { font-size: 12px; flex-wrap: wrap; padding: 7px 14px; border-bottom: 1px solid var(--border-strong); }
.steps { margin: 0 0 0 auto; padding: 0; list-style: none; font-size: 12px; color: var(--text-muted); }
.steps li + li::before { content: "›"; color: var(--text-faint); margin-right: 6px; }
.steps [aria-current] { color: var(--text); font-weight: 600; }
.live { min-height: 0; overflow: auto; padding: 10px 14px; display: flex; flex-direction: column; gap: 9px; flex: 1;
  color: var(--text-strong); font: 12px var(--font-mono); font-variant-numeric: tabular-nums; }
.live p { margin: 0; }
.settings { display: grid; grid-template-columns: auto repeat(5, minmax(95px, 1fr)) auto; gap: 12px; }
.field { display: grid; gap: 5px; align-content: start; color: var(--text-muted); }
.field > * { color: var(--text-strong); }
.eyes { gap: 3px; }
.actions { gap: 12px; padding-bottom: 10px; border-bottom: 1px solid var(--border-strong); }
.actions p { flex: 1; line-height: 1.45; }
.error { color: var(--danger-text); }
.review { min-height: 0; flex: 1; display: grid; grid-template-columns: minmax(0, 1.12fr) minmax(0, 1fr); gap: 16px; }
.review > * { overflow: auto; min-width: 0; }
.figures { padding-left: 14px; border-left: 1px solid var(--border-strong); }
.previews { display: grid; grid-template-columns: minmax(0, .7fr) repeat(2, minmax(0, 1fr)); gap: 14px; }
.preview { min-width: 0; display: grid; align-content: start; gap: 8px; }
.preview header, .counts { display: flex; justify-content: space-between; align-items: baseline; gap: 6px; }
.preview header span, .detail { color: var(--text-muted); }
.preview-image { height: clamp(150px, 40vh, 500px); margin: 0 !important; }
.ready { color: var(--ok); }
.guide-overlay { pointer-events: none; fill: none; stroke: var(--warn); }
.guide-overlay rect { stroke-width: 1px; stroke-dasharray: 7 5; vector-effect: non-scaling-stroke; }
.guide-overlay circle { stroke-width: 2px; vector-effect: non-scaling-stroke; }
.progress progress { width: 100%; height: 8px; accent-color: var(--accent-bright); }
.counts { flex-wrap: wrap; }
.warning { color: var(--warn); min-height: 1.25em; }
@media (max-width: 900px), (max-height: 620px) {
  .review { grid-template-columns: 1fr; flex: none; }
  .figures { padding-left: 0; border: none; }
}
@media (max-width: 900px) {
  .settings { grid-template-columns: repeat(4, minmax(0, 1fr)); }
  .settings .field:first-child { grid-column: span 2; }
  .steps { display: none; }
  .actions { flex-wrap: wrap; }
}
@media (max-width: 690px) {
  .previews { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .wide { order: 1; grid-column: span 2; }
  .studies { margin: 0; padding: 0; border: none; }
  .settings { grid-template-columns: repeat(3, minmax(0, 1fr)); }
}
</style>
