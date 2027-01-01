<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import UiRow from "@src/ui/UiRow.vue";
import UiPageBar from "@src/ui/UiPageBar.vue";
import { computed, nextTick, onBeforeUnmount, reactive, ref, watch } from "vue";
import "@src/ui/native-controls.css";
import { useSession } from "@lib/orchestrator/client";
import ProfileMark from "@src/components/ProfileMark.vue";
import StateGlyph from "@src/components/StateGlyph.vue";
import { controllerSession, useControllerGrant, useOutputOff } from "@src/components/controller-session";
import { OUTPUT_OFF } from "@lib/motion-status";
import { profileMarkTitle } from "@src/components/controller-status";
import type { Status } from "@src/ui/status";
import UiButton from "@src/ui/UiButton.vue";
import UiNumberField from "@src/ui/UiNumberField.vue";
import UiSegmented from "@src/ui/UiSegmented.vue";
import UiToggle from "@src/ui/UiToggle.vue";
import OfflineAnalysis from "./OfflineAnalysis.vue";
import StepRail from "./StepRail.vue";
import AimPicture from "./AimPicture.vue";
import PatternPicture from "./PatternPicture.vue";
import AxesPicture from "./AxesPicture.vue";
import ScanGrid from "./ScanGrid.vue";
import ResponseFigures from "./ResponseFigures.vue";
import ResonanceLadder from "./ResonanceLadder.vue";
import VerifyPicture from "./VerifyPicture.vue";
import MirrorRecords from "./MirrorRecords.vue";
import RecordResponse from "./RecordResponse.vue";
import { calibrateDynamics, cutText, type Record2 } from "./contract";
import { primaryAction, secondaryAction } from "./primary-slot";
import { unresolvedAxes, type AxisChoice, type RecordsSlot } from "./records";
import { verifyRegressions, type StepId } from "./procedure";
import { aimCause, axesCause, patternCause, verifyCause } from "./step-causes";
import { DEFAULT_LIVE_SETTINGS, MAX_AMPLITUDE_V, MAX_GAIN_DB, measurementEyes, studyBlocks, validateLiveSettings, type LiveEye,
  type LiveSettings } from "./study";

const session = useSession(calibrateDynamics, "calibrate-dynamics");
const { telemetry } = session;
const mode = ref<"live" | "offline">("live");
const settings = reactive<LiveSettings>({ ...DEFAULT_LIVE_SETTINGS });
let restored = false;
/** The settings last restored or remembered: an edit is any change from them. */
let adopted = JSON.stringify(settings);
watch(() => telemetry.preferred, preferred => {
  if (restored || !preferred) return;
  restored = true;
  Object.assign(settings, preferred, { source: settings.source });
  adopted = JSON.stringify(settings);
}, { immediate: true });
// Every valid edit is kept at once, so a setting never reverts with the next session.
let rememberTimer: ReturnType<typeof setTimeout> | undefined;
watch(settings, () => {
  if (running.value || JSON.stringify(settings) === adopted) return;
  adopted = JSON.stringify(settings);
  clearTimeout(rememberTimer);
  rememberTimer = setTimeout(rememberNow, REMEMBER_DELAY_MS);
}, { deep: true });
function rememberNow() {
  rememberTimer = undefined;
  try { validateLiveSettings(settings); } catch { return; }
  void session.call("remember", { ...settings }).catch(() => {});
}
/** A window closed right after an edit still keeps it. */
function flushRemember() {
  if (rememberTimer === undefined) return;
  clearTimeout(rememberTimer);
  rememberNow();
}
window.addEventListener("beforeunload", flushRemember);
onBeforeUnmount(() => {
  window.removeEventListener("beforeunload", flushRemember);
  flushRemember();
});
const eyeChoices = [{ id: "both", label: "Both" }, { id: "L", label: "Left" }, { id: "R", label: "Right" }] as const;
const settingsFields = [
  { key: "hz", caption: "PWM", min: 200, max: 2000, step: 10, digits: 1, unit: "Hz", title: "LED PWM frequency" },
  { key: "dutyPct", caption: "Duty", min: 0.1, max: 10, step: 0.1, digits: 2, unit: "%", title: "LED duty cycle" },
  { key: "thresholdPct", caption: "Threshold", min: 0.1, max: 99, step: 1, digits: 1, unit: "%",
    title: "Lowest spot threshold, % of full scale; the frame's noise floor raises it" },
  { key: "gainDb", caption: "Gain", min: 0, max: MAX_GAIN_DB, step: 1, digits: 1, unit: "dB",
    title: "Fovea camera gain; with Auto gain, where Aim starts its search" },
  { key: "amplitudeV", caption: "Drive", min: 0.05, max: MAX_AMPLITUDE_V, step: 0.05, digits: 2, unit: "V", title: "Drive amplitude" },
  { key: "aimLimitV", caption: "Aim limit", min: 1, max: 100, step: 1, digits: 1, unit: "V",
    title: "No commanded mirror position leaves ±this on either axis" },
] as const;

const REMEMBER_DELAY_MS = 300;
const commandPeak = computed(() => telemetry.command ? Math.max(...eyes.value.map(eye => telemetry.command!.peakV[eye])) : null);
const commandLimit = computed(() => telemetry.command?.limitV ?? shown.value.aimLimitV ?? DEFAULT_LIVE_SETTINGS.aimLimitV ?? 20);
/** Fraction of the gauge the peak fills; the limit tick sits at 80 %. */
const commandFill = computed(() => commandPeak.value === null ? 0 : Math.min(1, 0.8 * commandPeak.value / commandLimit.value));
/** Steps that fly programs; the others send nothing to the drive. */
const SENDING: readonly StepId[] = ["pattern", "axes", "scan", "verify"];
const commandShown = computed(() => running.value && !!telemetry.step && SENDING.includes(telemetry.step));
const commandTitle = computed(() => "Drive command: the largest |volts| the planner sent this step, against the aim limit" + (telemetry.command
  ? ` · ${eyes.value.map(eye => `${eye} ${telemetry.command!.peakV[eye].toFixed(2)} V`).join(" · ")} · limit ±${telemetry.command.limitV} V`
    + (telemetry.command.over ? " · past the limit" : "")
  : ""));
const running = computed(() => telemetry.phase !== "idle" && telemetry.phase !== "fault");
/** The settings take no edit: during a run, and until the app is open, which could not keep it. */
const locked = computed(() => !telemetry.ready || running.value || !!pending.value);
const shown = computed(() => running.value || !telemetry.settings ? (telemetry.settings ?? settings) : settings);
const eyes = computed(() => measurementEyes(shown.value.eye ?? "both"));
const study = computed(() => shown.value.study ?? "response");
const blocks = computed(() => telemetry.blocks.length ? telemetry.blocks : studyBlocks(settings));
/** The plots' frequency axis from the first tone on. */
const highestPlanned = computed(() => Math.max(...blocks.value.map(block => block.frequencyHz)));
const auto = computed(() => shown.value.autoAlign !== false);
const DEV = import.meta.env.DEV;
const sim = computed(() => (telemetry.result?.settings ?? shown.value).source === "sim");
const LOCKED = "Locked while running";
const switchTitle = computed(() => running.value ? { autoGain: LOCKED, autoAlign: LOCKED, sim: LOCKED } : {
  autoGain: "Aim sets the gain for an unclipped spot",
  autoAlign: "The wide camera finds the LED and the mirrors centre it",
  sim: "Run on a simulated rig",
});

const viewed = ref<StepId | null>(null);
watch(() => telemetry.step, () => { viewed.value = null; });
watch(() => telemetry.preparedAt, () => { viewed.value = null; });
const viewing = computed<StepId>(() =>
  viewed.value && telemetry.steps[viewed.value] !== "locked" ? viewed.value : telemetry.step ?? "aim");
function view(id: StepId) {
  viewed.value = id === telemetry.step ? null : id;
}

const pending = ref("");
const commandError = ref("");
async function control(command: "prepare" | "advance" | "retry" | "stop") {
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
/** The controller cut the mirrors and its output stays off: the operator re-arms it, then starts again. */
const cutUnarmed = ref(false);
watch(() => telemetry.cut, cut => { cutUnarmed.value = !!cut; }, { immediate: true });
async function rearm() {
  pending.value = "rearm";
  commandError.value = "";
  try {
    await controllerSession().call("enable", undefined);
    await session.call("rearmed", undefined);
    cutUnarmed.value = false;
  } catch (error) {
    commandError.value = error instanceof Error ? error.message : String(error);
  } finally {
    pending.value = "";
  }
}
async function rerun(cell: { eye: LiveEye; block: number }) {
  commandError.value = "";
  try { await session.call("rerun", cell); }
  catch (error) { commandError.value = error instanceof Error ? error.message : String(error); }
}
const current = computed(() => telemetry.step);
/** A cut ends the run: nothing but Re-arm helps until the controller's output is back. */
const cutNow = computed(() => !!telemetry.cut);
const canAdvance = computed(() => running.value && !telemetry.busy && !!current.value && !cutNow.value && telemetry.phase !== "restoring" &&
  telemetry.steps[current.value] === "passed" && current.value !== "verify");
const canRetry = computed(() => running.value && !telemetry.busy && !!current.value && !cutNow.value && telemetry.phase !== "restoring");
/** Verify flew earlier choices: Retry flies the new set. */
const verifyStale = computed(() => !!telemetry.flown && telemetry.steps.verify === "active" && !telemetry.busy);
const regressions = computed(() => verifyStale.value ? [] : verifyRegressions(telemetry.verify));
const runStored = computed(() => telemetry.result
  ? Object.fromEntries(eyes.value.map(eye => [eye, telemetry.result!.records[eye]?.stored ?? null])) as Partial<Record<LiveEye, Record2>>
  : telemetry.stored);
const canRerun = computed(() => running.value && !telemetry.busy && (current.value === "scan" || current.value === "fit"));
/** The first cause in view: a command error, the cut, the session's message, then a failed step's own cause.
 *  A run that ended leaves its failed step on the muted rail, not in the message. */
const failedStep = computed(() => running.value && telemetry.step && telemetry.steps[telemetry.step] === "failed" ? telemetry.step : null);
const message = computed(() => commandError.value || (telemetry.cut ? cutText(telemetry.cut) : "") || telemetry.message ||
  (failedStep.value ? NAMES[failedStep.value] + " · " + (verdicts.value[failedStep.value] ?? "failed") : "") ||
  (!running.value && startBlocked.value?.message || ""));
const messageIsError = computed(() => !!commandError.value || !!telemetry.cut || telemetry.phase === "fault" || !!failedStep.value ||
  (!running.value && !!telemetry.message));
const NAMES: Record<StepId, string> = { aim: "Aim", pattern: "Pattern", axes: "Axes", scan: "Scan", fit: "Fit", verify: "Verify" };
const atVerify = computed(() => current.value === "verify");
const nextTitle = computed(() => atVerify.value ? "Verify is the last step"
  : canAdvance.value ? "Run the next step" : telemetry.busy ? "Wait for the step to finish" : "Runs when this step passes");
const startBlocked = computed(() => shown.value.source === "sim" ? null : telemetry.blocked);
/** A run of the real mirrors cannot start, and the cut names its own cause. */
const outputOff = useOutputOff();
const halted = computed(() => !!outputOff.value && !telemetry.cut && shown.value.source !== "sim");
const startTitle = computed(() => startBlocked.value ? `${startBlocked.value.code} · ${startBlocked.value.message}` : telemetry.phase === "fault"
  ? "Rig restoration failed: " + telemetry.message + " · Check the rig, then close and reopen Mirror Dynamics"
  : halted.value ? OUTPUT_OFF : "Lease the rig and start Aim");
const STEP_VERDICT: Record<StepId, () => string | undefined> = {
  aim: () => aimCause(telemetry.aim, eyes.value) || undefined,
  pattern: () => patternCause(telemetry.pattern, eyes.value) || undefined,
  axes: () => axesCause(telemetry.axes, eyes.value) || undefined,
  scan: () => { const n = telemetry.cells.filter(c => c.state === "rejected").length; return n ? n + " rejected" : undefined; },
  fit: () => {
    const records = Object.values(telemetry.result?.records ?? {});
    const open = records.reduce((n, r) => n + (r?.axes ? (["x", "y"] as const).filter(a => r.axes![a].verdict === "conflicts").length : 0), 0);
    const failures = telemetry.result?.issues.filter(i => /Ladder failed|No record/.test(i)) ?? [];
    return open ? `${open} conflict${open > 1 ? "s" : ""} · Keep or Replace` : failures[0] ?? telemetry.result?.issues[0]
      ?? (fitConfirmsNothing.value ? "no axis confirmed · Verify decides" : undefined);
  },
  verify: () => verifyCause(telemetry.verify, eyes.value) || Object.values(telemetry.verify?.eyes ?? {})
    .map(v => v.spreadPct === null ? undefined : v.spreadPct.toFixed(1) + "% spread")[0],
};
/** Fit passed without confirming any axis: every one cannot be confirmed or has no evidence. */
const fitConfirmsNothing = computed(() => {
  const verdicts = Object.values(telemetry.result?.records ?? {}).flatMap(r => r?.measured && r.axes ? [r.axes.x.verdict, r.axes.y.verdict] : []);
  return verdicts.length > 0 && verdicts.every(v => v === "unconfirmed" || v === "no-evidence");
});
const verdicts = computed(() => Object.fromEntries(Object.entries(STEP_VERDICT).map(([id, f]) => [id, f()])) as Partial<Record<StepId, string>>);

/** The ladder panel a failed axis's records row points at. */
const ladderFocus = ref<string | null>(null);
function showLadder(key: string) {
  ladderFocus.value = key;
  view("scan");
  void nextTick(() => document.getElementById(`ladder-${key}`)?.scrollIntoView({ block: "nearest" }));
}
watch(() => telemetry.result, () => { ladderFocus.value = null; });

/** What the records allow: at Verify the primary slot is their Save, or Done when they stand. */
const footerSave = ref<RecordsSlot>({ slot: "save", canSave: false, blocker: null, worse: false, title: "" });
/** Conflicts still waiting for Keep or Replace. */
const openChoices = computed(() => telemetry.result?.status === "rejected" ? 0 : Object.entries(telemetry.result?.records ?? {})
  .reduce((n, [eye, r]) => n + (r?.axes ? unresolvedAxes(r.axes, telemetry.choices?.[eye as LiveEye]).length : 0), 0));

interface SlotButton { label: string; icon: string; title: string; run: () => void; pending?: boolean; disabled?: boolean; variant?: "default"; class?: object;
  /** Beside the label; null keeps its place. */ count?: number | null }
const action = computed(() => primaryAction({ running: running.value, cutUnarmed: cutUnarmed.value, step: current.value,
  state: current.value && telemetry.steps[current.value], busy: telemetry.busy, stale: verifyStale.value, records: footerSave.value }));
const start = computed<SlotButton>(() => ({ label: "Start", icon: "play", title: startTitle.value, pending: pending.value === "prepare",
  disabled: telemetry.phase === "fault" || !!startBlocked.value, run: () => control("prepare") }));
const rearmed = computed<SlotButton>(() => ({ label: "Re-arm", icon: "refresh", pending: pending.value === "rearm",
  title: "Mirror output stays off after the controller cut it · Switch it back on, then Start", run: rearm }));
const retry = computed<SlotButton>(() => ({ label: "Retry", icon: "refresh", pending: pending.value === "retry", disabled: !canRetry.value,
  title: verifyStale.value ? "Choices changed after Verify · Retry flies them" : canRetry.value ? "Run this step again"
    : cutNow.value ? "The controller cut the mirrors · Re-arm" : "Wait for the step to finish", run: () => control("retry") }));
const primary = computed<SlotButton>(() => {
  switch (action.value) {
    case "start": return start.value;
    case "rearm": return rearmed.value;
    case "retry": return retry.value;
    case "done": return { label: "Done", icon: "check", title: "Nothing to write: the stored records stand · release the rig", pending: pending.value === "stop",
      run: () => control("stop") };
    case "next": return { label: "Next", icon: "chevron-right", title: nextTitle.value, pending: pending.value === "advance", disabled: !canAdvance.value,
      run: () => control("advance") };
    case "save": {
      const { canSave, blocker, worse, title } = footerSave.value;
      return { label: "Save", icon: blocker?.icon ?? (worse ? "warning" : "file-export"), title, pending: saving.value, disabled: !canSave,
        variant: canSave && !worse ? undefined : "default", class: { decide: blocker?.decide, worse }, count: blocker?.count ?? null, run: () => save(false) };
    }
  }
});
const secondary = computed(() => {
  const second = secondaryAction({ running: running.value, cutUnarmed: cutUnarmed.value, records: footerSave.value });
  return second && (second === "start" ? start : rearmed).value;
});

const saving = ref(false);
const saveError = ref("");
async function choose(eye: LiveEye, axis: "x" | "y", choice: AxisChoice) {
  saveError.value = "";
  try { await session.call("choose", { eye, axis, choice }); }
  catch (error) { saveError.value = error instanceof Error ? error.message : String(error); }
}
async function save(provisional: boolean) {
  const result = telemetry.result;
  if (!result) return;
  saving.value = true;
  saveError.value = "";
  try {
    await session.call("save", { eyes: [...measurementEyes(result.settings.eye)], provisional });
  } catch (error) {
    saveError.value = error instanceof Error ? error.message : String(error);
  } finally {
    saving.value = false;
  }
}

const grant = useControllerGrant();
const BASELINE_ONLY = "Mirror Dynamics measures only under the baseline profile";
const profileRequirement = computed<{ state: Status; title: string }>(() => {
  const profile = telemetry.rig?.profile ?? null;
  const base = profileMarkTitle(grant.value) + " · " + BASELINE_ONLY;
  if (profile === "baseline") return { state: "ok", title: base };
  if (profile === "lifted") return { state: "warning", title: base };
  if (running.value) return { state: "pending", title: "Baseline requested · " + BASELINE_ONLY };
  return { state: "idle", title: base };
});

function exportDraft() {
  const draft = telemetry.result;
  if (!draft) return;
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([JSON.stringify({ ...draft, pattern: telemetry.pattern, axes: telemetry.axes,
    verify: telemetry.verify }, null, 2)], { type: "application/json" }));
  const side = draft.settings.eye && draft.settings.eye !== "both" ? "-" + draft.settings.eye : "";
  link.download = "mirror-dynamics-" + (draft.settings.source === "sim" ? "sim-" : "") + draft.status + "-" + draft.rig.controllerSerial + side + ".json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}
</script>

<template>
  <section class="mirror-workbench native-controls ui-controls">
    <UiPageBar as="nav" wrap aria-label="Measurement source">
      <UiSegmented v-model="mode" label="Measurement source" :options="[{ value: 'live', label: 'Live', title: 'Live calibration' }, { value: 'offline', label: 'Recording and demo', disabled: running || !!pending }]" />
      <UiSegmented v-if="mode === 'live'" :model-value="study" label="Calibration study" @update:model-value="settings.study = $event ?? study" :options="[
        { value: 'response', label: 'Frequency response', disabled: locked, title: '10–160 Hz in nine steps, then the resonance ladder, 200–345 Hz' },
        { value: 'quick', label: 'Quick', disabled: locked, title: '10, 40 and 80 Hz' }]" />
      <p v-if="mode === 'live'" class="message" :class="{ error: messageIsError }" :role="messageIsError ? 'alert' : undefined" :title="message || undefined">
        <StateGlyph :class="{ hidden: !message }" :state="messageIsError ? 'fault' : startBlocked && !running ? 'idle' : 'pending'" :size="12" /><span>{{ message }}</span></p>
      <span v-if="mode === 'live' && halted" class="halted" :title="OUTPUT_OFF"><StateGlyph state="fault" :size="12" :title="OUTPUT_OFF" />halted</span>
      <span v-if="mode === 'live'" class="profile" :title="profileRequirement.title">
        <span class="text-label">Profile</span><ProfileMark :grant="grant" /><StateGlyph :state="profileRequirement.state" :title="profileRequirement.title" />
      </span>
    </UiPageBar>
    <OfflineAnalysis v-show="mode === 'offline'" class="offline" />
    <main v-if="mode === 'live'" class="live">
      <div class="bars">
      <div class="run">
        <!-- One button through the whole procedure, so that the keyboard focus stays on it. -->
        <UiButton class="primary" :class="primary.class" :variant="primary.variant ?? 'primary'" :icon="primary.icon" :pending="primary.pending" :disabled="primary.disabled"
          :title="primary.title" @click="primary.run">{{ primary.label }}<span v-if="primary.count !== undefined" class="count" :class="{ hidden: primary.count === null }">{{ primary.count ?? 0 }}</span></UiButton>
        <UiSegmented :model-value="shown.eye ?? 'both'" label="Foveas to measure" @update:model-value="settings.eye = $event ?? 'both'"
          :options="eyeChoices.map(({ id, label }) => ({ value: id, label, disabled: locked, title: running ? LOCKED : undefined }))" />
        <StepRail :steps="telemetry.steps" :step="telemetry.step" :viewing="viewing" :busy="telemetry.busy" :verdicts="verdicts" :unconfirmed="fitConfirmsNothing ? ['fit'] : []" :decide="{ fit: running ? openChoices : 0 }"
          :sim="sim" :stale="!running && telemetry.steps.aim !== 'locked'" @view="view" />
        <div class="actions">
          <span class="command" :class="{ hidden: !commandShown, over: telemetry.command?.over }" :title="commandTitle" role="meter"
            :aria-valuenow="commandPeak ?? 0" :aria-valuemax="commandLimit" aria-label="Drive command against the aim limit">
            <span class="gauge"><span class="fill" :style="{ inlineSize: 100 * commandFill + '%' }" /><span class="limit" /></span>
            <span class="value">{{ commandPeak === null ? '—' : commandPeak.toFixed(1) + ' V' }}</span>
          </span>
          <UiButton v-if="secondary" class="again" :icon="secondary.icon" :pending="secondary.pending" :disabled="secondary.disabled" :title="secondary.title" @click="secondary.run">{{ secondary.label }}</UiButton>
          <UiButton v-else class="again" :icon="retry.icon" :class="{ hidden: !running || action === 'retry', refly: verifyStale }" :disabled="retry.disabled" :pending="retry.pending" :title="retry.title" @click="retry.run">{{ retry.label }}</UiButton>
          <UiButton variant="running" icon="stop" :class="{ hidden: !running }" :disabled="telemetry.phase === 'restoring'"
            :pending="pending === 'stop'" title="Stop the mirrors at neutral, restore the cameras, release the rig"
            @click="control('stop')">Stop</UiButton>
        </div>
      </div>
      <!-- One band in both states: running only disables the fields, so the stage never moves. -->
      <section class="controls" aria-label="Live calibration settings">
        <UiRow v-for="field in settingsFields" :key="field.key" inline press :label="field.caption" :title="running ? field.title + ' · ' + LOCKED : field.title">
          <UiNumberField :model-value="shown[field.key] ?? DEFAULT_LIVE_SETTINGS[field.key]" :label="field.title" :min="field.min" :max="field.max" :step="field.step"
            :digits="field.digits" :unit="field.unit" live :disabled="locked" @update:model-value="settings[field.key] = $event" />
        </UiRow>
        <UiRow inline press label="Auto gain" :title="switchTitle.autoGain">
          <UiToggle :model-value="shown.autoGain !== false" label="Auto gain" :title="switchTitle.autoGain" :disabled="locked"
            @update:model-value="settings.autoGain = $event" />
        </UiRow>
        <UiRow inline press label="Auto-align" :title="switchTitle.autoAlign">
          <UiToggle :model-value="auto" label="Auto-align" :title="switchTitle.autoAlign" :disabled="locked"
            @update:model-value="settings.autoAlign = $event" />
        </UiRow>
        <UiRow v-if="DEV" inline press label="Simulated" :title="switchTitle.sim">
          <UiToggle :model-value="shown.source === 'sim'" label="Simulated rig" :title="switchTitle.sim" :disabled="locked"
            @update:model-value="settings.source = $event ? 'sim' : 'rig'" />
        </UiRow>
      </section>
      </div>
      <div class="stage" :class="{ sim, aim: viewing === 'aim' }" :style="{ '--pictures': eyes.length + 1 }">
        <AimPicture v-if="viewing === 'aim'" :session="session" :picture="telemetry.aim" :eyes="eyes" :auto="auto" :frozen="!!telemetry.cut" />
        <PatternPicture v-else-if="viewing === 'pattern'" :session="session" :picture="telemetry.pattern" :eyes="eyes"
          :hz="shown.hz" :duty-pct="shown.dutyPct" />
        <AxesPicture v-else-if="viewing === 'axes'" :session="session" :picture="telemetry.axes" :eyes="eyes" />
        <div v-else-if="viewing === 'scan'" class="split">
          <div v-if="study === 'response'" class="scan-column">
            <ScanGrid :session="session" :blocks="blocks" :cells="telemetry.cells" :eyes="eyes" :can-rerun="canRerun"
              :issues="telemetry.result?.issues ?? []" @rerun="rerun" />
            <ResonanceLadder :session="session" :ladder="telemetry.resonance" :eyes="eyes" :stored="telemetry.stored"
              :thumbs="telemetry.resonanceThumbs" :focus="ladderFocus" />
          </div>
          <ScanGrid v-else :session="session" :blocks="blocks" :cells="telemetry.cells" :eyes="eyes" :can-rerun="canRerun"
            :issues="telemetry.result?.issues ?? []" @rerun="rerun" />
          <ResponseFigures :eyes="eyes" :tones="telemetry.tones" :highest="highestPlanned" :result="null" :cells="telemetry.cells" />
        </div>
        <div v-else-if="viewing === 'fit'" class="split">
          <!-- As at Scan: the grid at the left, the plots at the right. -->
          <ResponseFigures :eyes="eyes" :tones="telemetry.result?.tones ?? telemetry.tones" :highest="highestPlanned" :result="telemetry.result" fit
            :cells="telemetry.cells" :choices="telemetry.choices">
            <ScanGrid :session="session" :blocks="blocks" :cells="telemetry.cells" :eyes="eyes" :can-rerun="canRerun"
              :issues="telemetry.result?.issues ?? []" @rerun="rerun" />
          </ResponseFigures>
        </div>
        <VerifyPicture v-else :session="session" :picture="telemetry.verify" :eyes="eyes" :stored="telemetry.stored" :flown="telemetry.flown"
          :run-stored="runStored"
          :stale="!!telemetry.flown && telemetry.steps.verify === 'active' && !telemetry.busy" />
      </div>
      <footer class="records">
        <MirrorRecords :stored="telemetry.stored" :result="telemetry.result" :saved="telemetry.saved" :saving="saving"
          :error="saveError" :verified="telemetry.steps.verify === 'passed'" :fitted="telemetry.steps.fit === 'passed'"
          :choices="telemetry.choices" :busy="telemetry.busy" :regressions="regressions" :sim="sim" :running="running" @save="save" @choose="choose" @ladder="showLadder" @slot="footerSave = $event" />
        <UiButton icon="file-export" class="export" :class="{ hidden: !telemetry.result }" title="Export the observations and step pictures as JSON"
          aria-label="Export" @click="exportDraft" />
      </footer>
      <RecordResponse v-if="viewing === 'aim'" class="response" :stored="telemetry.stored" />
    </main>
  </section>
</template>

<style scoped>
.mirror-workbench { display: flex; flex-direction: column; height: 100%; min-height: 0; }
.offline { flex: 1; min-height: 0; overflow: auto; }
.actions { display: flex; align-items: center; gap: var(--sp-6); }
.profile { display: inline-flex; align-items: center; justify-content: center; gap: var(--sp-4); margin-left: auto; }
.halted { flex: none; display: inline-flex; align-items: center; gap: var(--sp-4); margin-inline-start: auto; color: var(--danger-text); font: var(--fs-label)/1 var(--font-mono); }
.halted + .profile { margin-inline-start: 0; }
.live { min-height: 0; overflow: auto; padding: var(--sp-8); display: flex; flex-direction: column; gap: var(--sp-8); flex: 1;
  color: var(--text-strong); font: var(--fs-body) var(--font-mono); font-variant-numeric: tabular-nums; }
.bars { flex: none; display: flex; flex-direction: column; gap: var(--sp-2); }
.run, .controls { flex: none; display: flex; align-items: center; gap: var(--sp-8); min-block-size: var(--h-control); }
.controls { gap: var(--sp-2) var(--sp-12); flex-wrap: wrap; }
.controls > * { flex: none; }
.actions { flex: none; margin-inline-start: auto; }
.command { display: inline-flex; align-items: center; gap: var(--sp-4); color: var(--text-muted); font: var(--fs-label) var(--font-mono);
  font-variant-numeric: tabular-nums; }
.gauge { position: relative; inline-size: var(--w-short); block-size: 6px; border-radius: var(--radius); background: var(--tint-2); overflow: hidden; }
.gauge .fill { position: absolute; inset: 0 auto 0 0; background: var(--text-muted); }
.gauge .limit { position: absolute; inset: 0 auto 0 80%; inline-size: 1px; background: var(--text); }
.command .value { inline-size: 6ch; text-align: right; }
.command.over { color: var(--danger-text); }
.command.over .fill { background: var(--danger); }
.hidden { visibility: hidden; }
/* In the bar's free end, two lines where one is too short: the bar is as high with it as without, so that nothing moves when it speaks. */
.message { flex: 1 1 0; min-inline-size: 0; margin: calc(-1 * var(--sp-4)) 0; display: flex; align-items: center; gap: var(--sp-6); block-size: calc(2 * var(--h-table-row)); color: var(--text-muted); font-size: var(--fs-label); }
.message.error { color: var(--danger-text); }
.message > span { min-inline-size: 0; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; line-height: var(--h-table-row); }
.primary { min-width: var(--w-select); }
.refly { box-shadow: 0 0 0 1px var(--accent-bright); }
.again { min-inline-size: var(--w-label); }
footer:has(.full) { flex-shrink: 1; min-block-size: calc(5 * var(--h-control)); }
.export { flex: none; align-self: flex-start; }
footer > :first-child { flex: 1; min-inline-size: 0; }
.primary .count { margin-left: var(--sp-4); font-weight: var(--fw-strong); }
.primary.decide :deep(.button-icon), .primary.decide .count { color: var(--decide); }
.primary.worse { color: var(--warn); border-color: var(--warn); }
.stage { container-type: size; flex: 1 0 0; min-height: var(--w-slider); overflow: hidden; margin: calc(-1px - var(--sp-4)); padding: var(--sp-4); border: 1px solid transparent; border-radius: var(--radius); }
/* As high as its pictures; what they leave shows the records' response. */
.stage.aim { flex: 10000 1 0; max-block-size: calc((100vw - 2 * var(--sp-8) - (var(--pictures) - 1) * var(--sp-8)) / var(--pictures) * 3 / 4 + var(--captions, var(--h-caption)) + var(--sp-6) + 2 * var(--sp-4) + 2px); }
.response { flex: 1 1 0; min-block-size: 0; }
.stage.sim { border-color: var(--warn); background: color-mix(in srgb, var(--warn) 5%, transparent); }
.stage > * { height: 100%; }
.scan-column { display: grid; grid-template-rows: minmax(0, 2fr) minmax(0, 3fr); gap: var(--sp-8); min-height: 0; overflow: hidden; }
.split { display: grid; grid-template-columns: minmax(0, 1.1fr) minmax(0, 1fr); grid-template-rows: minmax(0, 1fr); gap: var(--sp-12);
  overflow: auto; }
.split > * { min-height: 0; }
/* The pictures give way first, down to the stage's least height; then the records scroll inside themselves. */
footer { flex: none; display: flex; align-items: stretch; justify-content: space-between; gap: var(--sp-12); padding-top: var(--sp-8);
  border-top: 1px solid var(--border); }
@media (max-width: 1000px) {
  /* The rows run on into each other; what only a run shows comes last. */
  .bars { flex-flow: row wrap; align-items: center; gap: var(--sp-2) var(--sp-8); }
  .run, .controls { display: contents; }
  .actions { order: 1; }
  /* One below the other, each as high as it takes to read it; the step scrolls. */
  .split { --grid: calc(6 * var(--h-control)); grid-template-columns: minmax(0, 1fr); grid-template-rows: max-content minmax(calc(10 * var(--h-control)), 1fr); }
  .split > * { min-height: auto; }
  .scan-column { grid-template-rows: var(--grid) calc(12 * var(--h-control)); }
  .stage.aim { --captions: calc(2 * var(--h-caption)); }
}
</style>
