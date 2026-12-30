<!-- -------------------------------------------------
Copyright (c) 2025 Yuxuan Zhang, dev@z-yx.cc
This source code is licensed under the MIT license.
You may find the full license in project root directory.
--------------------------------------------------- -->
<!--
  Thin per-camera config view. Reads the live property snapshot from the
  manage-cameras session telemetry and routes every edit through a command; the
  orchestrator owns the camera and persists changes. No `core` access here.

  Three variants:
  - "single"  — full per-camera panel (the original view);
  - "linked"  — an L/R camera while the Fovea Pair link holds: preview + Role
                (editing Role is how you unlink) + read-only value rows;
  - "pair"    — the Fovea Pair strip: one set of controls writing to BOTH
                cameras (`setPair`/`setPairPixelFormat`), bound to the LEFT
                camera's snapshot as the representative readback, gated behind
                the unify prompt while the two configs diverge.

  Sliders follow the last written value rather than the ~1 Hz snapshot
  (`useLocalEcho`).
-->
<script setup lang="ts">
import {
  computed,
  ref,
  shallowRef,
  type Ref,
} from "vue";
import Badge from "@src/components/Badge.vue";
import StreamView from "@src/components/StreamView.vue";
import StateGlyph from "@src/components/StateGlyph.vue";
import UiButton from "@src/ui/UiButton.vue";
import UiIcon from "@src/ui/UiIcon.vue";
import UiPanel from "@src/ui/UiPanel.vue";
import UiRow from "@src/ui/UiRow.vue";
import UiSelect from "@src/ui/UiSelect.vue";
import "@src/ui/native-controls.css";
import { useLocalEcho } from "@src/composables/liveInput";
import ParameterRow, { type ModeOption, type Parameter } from "./ParameterRow.vue";
import { CAMERA_CONTROLS, ROLE, THEME, TRIGGER_FRAME_MARGIN_US } from "@lib/camera-config";
import { bindField, usePipeView, type Session } from "@lib/orchestrator/client";
import { nodeId } from "@lib/orchestrator/graph-contract";
import type {
  CameraView,
  ManageCamerasContract,
  Range,
  TriggerTestVerdict,
} from "./contract";

// Readout formatters from the shared control schema — the same source the
// orchestrator snapshot uses, so the displayed value can't drift from the wire.
const controlFmt: Record<string, (v: number) => string> = Object.fromEntries(
  CAMERA_CONTROLS.map((c) => [c.key, c.format]),
);

const {
  serial = "",
  session,
  variant = "single",
} = defineProps<{
  /** Camera serial ("single"/"linked" variants; the "pair" panel derives its
   *  representative serial from telemetry). */
  serial?: string;
  session: Session<ManageCamerasContract>;
  variant?: "single" | "linked" | "pair";
}>();

const pair = computed(() => (variant === "pair" ? session.telemetry.pair : null));
// The pair panel binds the LEFT camera's snapshot as its readback; both
// cameras receive every write and both linked columns show their own truth.
const camSerial = computed(() => pair.value?.left ?? serial);

const view = computed<CameraView | undefined>(
  () => session.telemetry.views[camSerial.value],
);

// Raw preview off the native `camera:<serial>` pipe. The pair panel has no
// preview (both live in the linked columns) — safe to decide at setup: a pair
// instance is a dedicated element (v-if), its variant never changes.
const framePayload =
  variant === "pair" ? shallowRef(null) : usePipeView(nodeId.convert(serial));

const field = <K extends keyof CameraView>(key: K) =>
  variant === "pair"
    ? bindField(session, view, key, "setPair", (key, value) => ({
        key: key as string,
        value,
      }))
    : bindField(session, view, key, "set", (key, value) => ({
        serial: camSerial.value,
        key,
        value,
      }));

const send = (key: string, value: number) =>
  variant === "pair"
    ? session.call("setPair", { key, value })
    : session.call("set", { serial: camSerial.value, key, value });

/** Longer than one snapshot period, so a quantized readout has arrived. */
const ECHO_SETTLE_MS = 1200;
const echoNum = (live: () => number, write: (v: number) => unknown) =>
  useLocalEcho(live, write, { settleMs: ECHO_SETTLE_MS });

const clampTo = (v: number, r?: Range) =>
  r ? Math.min(Math.max(v, r.min), r.max) : v;
const inRange = (v: number, r?: Range) => !!r && v >= r.min && v <= r.max;

// log10(us)
function logExp(us: number) {
  return Math.log10(us);
}
logExp.inverse = (v: number) => Math.pow(10, v);

const AUTO_OPTIONS: ModeOption[] = [
  { value: "Off", label: "Manual" },
  { value: "Once", label: "Auto once" },
  { value: "Continuous", label: "Auto" },
];

const FLICKER_HZ = [50, 60, 100, 120];

const frameRate: Parameter = {
  key: "frame_rate",
  label: "Frame Rate",
  available: () => !!view.value?.frame_rate_available,
  mode: {
    model: field("frame_rate_enable"),
    options: [
      { value: true, label: "Manual" },
      { value: false, label: "Auto" },
    ],
    title: "Manual: the slider sets the rate; Auto: the camera free-runs",
  },
  manual: () => !!view.value?.frame_rate_enable,
  slider: echoNum(
    () => view.value?.frame_rate ?? 0,
    (v) => send("frame_rate", v),
  ),
  min: () => view.value?.frame_rate_range.min ?? 0,
  max: () => view.value?.frame_rate_range.max ?? 0,
  step: 1,
  detents: () =>
    FLICKER_HZ.filter((hz) => inRange(hz, view.value?.frame_rate_range)),
  readout: () => controlFmt.frame_rate(frameRate.slider.value),
  editUnits: "FPS",
  editValue: () => frameRate.slider.value,
  commit: (v) => {
    frameRate.slider.value = clampTo(v, view.value?.frame_rate_range);
  },
};

// Anti-flicker detents: exposure = a mains half-period rejects 100/120 Hz
// light flicker. Detents are in the SLIDER's model units — log10(µs) — so
// 1/60 s enters as log10(1e6 / 60). Round decades (1 ms, 10 ms, …) ride along.
const flickerUs = FLICKER_HZ.map((hz) => 1e6 / hz);
function exposureDetents(): number[] {
  const r = view.value?.exposure_range;
  if (!r || r.max <= r.min) return [];
  const us = flickerUs.filter((v) => inRange(v, r));
  for (let k = Math.ceil(logExp(Math.max(r.min, 1))); 10 ** k <= r.max; k++)
    if (10 ** k >= r.min) us.push(10 ** k);
  return [...new Set(us)].map(logExp);
}

const exposure: Parameter = {
  key: "exposure",
  label: "Exposure",
  available: () => !!view.value?.exposure_auto_available,
  mode: {
    model: field("exposure_auto"),
    options: AUTO_OPTIONS,
    title:
      "Manual: the slider sets exposure; Auto lets the camera meter it (once or continuously)",
  },
  manual: () => view.value?.exposure_auto === "Off",
  // Integer µs: anti-flicker detents like 1/60 s =
  // 16666.7 µs must land exactly, not at 16700 µs.
  slider: echoNum(
    () => logExp(view.value?.exposure ?? 1),
    (v) => send("exposure", Math.round(logExp.inverse(v))),
  ),
  min: () => logExp(view.value?.exposure_range.min ?? 1),
  max: () => logExp(view.value?.exposure_range.max ?? 1),
  step: 0.001,
  detents: exposureDetents,
  readout: () => controlFmt.exposure(logExp.inverse(exposure.slider.value)),
  editUnits: "ms",
  editValue: () => logExp.inverse(exposure.slider.value) / 1000,
  commit: (ms) => {
    exposure.slider.value = logExp(
      clampTo(ms * 1000, view.value?.exposure_range),
    );
  },
};

function dbControl(
  key: "gain" | "black_level",
  label: string,
  availableKey: "gain_auto_available" | "black_level_available",
): Parameter {
  const range = () => view.value?.[`${key}_range`];
  const ctl: Parameter = {
    key,
    label,
    available: () => !!view.value?.[availableKey],
    mode: {
      model: field(`${key}_auto`),
      options: AUTO_OPTIONS,
      title: `Manual: the slider sets ${label.toLowerCase()}; Auto lets the camera set it (once or continuously)`,
    },
    manual: () => view.value?.[`${key}_auto`] === "Off",
    slider: echoNum(
      () => view.value?.[key] ?? 0,
      (v) => send(key, v),
    ),
    min: () => range()?.min ?? 0,
    max: () => range()?.max ?? 0,
    step: 0.001,
    detents: () => undefined,
    readout: () => controlFmt[key](ctl.slider.value),
    editUnits: "dB",
    editValue: () => ctl.slider.value,
    commit: (v) => {
      ctl.slider.value = clampTo(v, range());
    },
  };
  return ctl;
}

const controls: Parameter[] = [
  frameRate,
  exposure,
  dbControl("gain", "Gain", "gain_auto_available"),
  dbControl("black_level", "Black Level", "black_level_available"),
];

// The pair panel edits everything EXCEPT frame rate: per-camera frame_rate is
// meaningless for the hardware-triggered foveas — the trigger cadence derives
// from exposure (see the trigger budget).
const available = computed(() => controls.filter((c) => c.available() && (variant !== "pair" || c.key !== "frame_rate")));

const role = field("role");
const ROLE_OPTIONS = [
  { value: undefined, label: "[ NONE ]" },
  { value: "L", label: "Fovea Left" },
  { value: "C", label: "Wide Angle" },
  { value: "R", label: "Fovea Right" },
] as const;

/** Why two claimed fovea roles do not make a pair, on the cameras that claim one. */
const pairBlocked = computed(() => view.value?.role === "L" || view.value?.role === "R" ? session.telemetry.pair_blocked : null);

/** Marks `busy` until the command ends. */
function during(busy: Ref<boolean>, command: Promise<unknown>) {
  busy.value = true;
  return command.finally(() => { busy.value = false; });
}

const FORMAT_BUSY = "Changing the pixel format; the preview resumes shortly";
const formatBusy = ref(false);
const format = computed(() => ({
  modelValue: view.value?.pixel_format,
  label: "Pixel format",
  options: (view.value?.pixel_format_options ?? []).map((value) => ({ value, label: value })),
  disabled: formatBusy.value || testing.value,
  title: "Sensor readout format; changing it briefly pauses the preview. 12-bit packed (e.g. BayerRG12p) reads full sensor depth to cut debayer quantization noise.",
}));
function changePixelFormat(format: string) {
  if (formatBusy.value || format === view.value?.pixel_format) return;
  return during(formatBusy, variant === "pair"
    ? session.call("setPairPixelFormat", { format })
    : session.call("setPixelFormat", { serial: camSerial.value, format }));
}

function reset() {
  void session.call("reset", { serial: camSerial.value });
}

// --- Fovea Pair extras ------------------------------------------------------

const divergent = computed(() => pair.value?.divergent ?? []);

const KEY_LABELS: Record<string, string> = { pixel_format: "Pixel Format" };
for (const c of CAMERA_CONTROLS) {
  KEY_LABELS[c.key] = c.label;
  if (c.autoKey) KEY_LABELS[c.autoKey] = `${c.label} mode`;
}
const divergentLabels = computed(() =>
  divergent.value.map((k) => KEY_LABELS[k] ?? k).join(", "),
);

// Unify runs seconds when pixel formats differ (two sequential reconfigure
// flows) — the buttons must show it and refuse re-entry.
const unifyBusy = ref(false);
function unify(source: string) {
  if (!unifyBusy.value) return during(unifyBusy, session.call("unifyPair", { source }));
}

const budgetText = computed(() => {
  const b = pair.value?.budget;
  if (!b) return "";
  const expUs = Math.max(b.exposureUsL, b.exposureUsR);
  // Name the BINDING term inline: the frame period is
  // max(exposure, camera readout floor) — attribute the rate honestly.
  const frameUs = b.minIntervalMs * 1000 - TRIGGER_FRAME_MARGIN_US;
  const term =
    frameUs > expUs + 1
      ? `readout floor ${(frameUs / 1000).toFixed(2)} ms`
      : `exposure ${(expUs / 1000).toFixed(2)} ms`;
  return `Max trigger rate ≈ ${b.maxRateHz.toFixed(1)} Hz (${term} + margins)`;
});
const budgetTitle = computed(() => {
  const b = pair.value?.budget;
  if (!b) return "";
  return (
    `${budgetText.value}\n` +
    `Trigger pulse covers the slower eye's exposure (${(b.pulseUs / 1000).toFixed(2)} ms). ` +
    `The minimum interval between triggers (${b.minIntervalMs.toFixed(2)} ms) adds the camera-reported ` +
    `readout floor and a fixed ${(TRIGGER_FRAME_MARGIN_US / 1000).toFixed(1)} ms overhead margin. ` +
    `The per-triple settle hold (Settings) adds on top when a tracking app drives the trigger.`
  );
});

// --- Trigger self-test (§Trigger test) --------------------------------------
const triggerTest = computed(() =>
  variant === "pair" ? session.telemetry.trigger_test : null,
);
const testing = computed(() => session.telemetry.trigger_testing);
function runTriggerTest() {
  if (testing.value || formatBusy.value || unifyBusy.value) return;
  void session.call("testTrigger", undefined);
}

type TriggerReadout = { text: string; tone: "muted" | "ok" | "warn" | "danger"; title: string };
const testedAt = (at: number) =>
  ` Tested ${new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}.`;
const triggerReadout = computed<TriggerReadout>(() => {
  if (testing.value)
    return {
      text: "testing…",
      tone: "muted",
      title:
        "Firing a software then hardware trigger on both fovea cameras.",
    };
  const r = triggerTest.value;
  if (!r)
    return {
      text: "untested",
      tone: "muted",
      title:
        "Run the trigger self-test to verify the camera→frame path (software) and the hardware trigger wiring.",
    };
  const token = (v: TriggerTestVerdict): string | null =>
    v.sw === "unavailable"
      ? "no probe"
      : v.sw === "fail"
        ? "camera"
        : v.hw === "fail"
          ? "wiring"
          : v.hw === "not-fired"
            ? "no pulse"
            : v.hw === "no-record"
              ? "no record"
              : null;
  const issues: string[] = [];
  let anyFail = false;
  for (const side of ["L", "R"] as const) {
    const t = token(r[side]);
    if (t) issues.push(`${side}: ${t}`);
    if (t === "camera" || t === "wiring" || t === "no pulse" || t === "no record") anyFail = true;
  }
  if (issues.length)
    return {
      text: issues.join(" · "),
      tone: anyFail ? "danger" : "muted",
      title:
        "camera = the software trigger produced no frame (camera or stream path). " +
        "wiring = software passed but the hardware pulse produced no frame — check that camera's J_CAM cable (trigger on camera Line3). " +
        "no pulse = the controller fired no hardware pulse; the wiring was not tested. " +
        "no record = no frame came, and the controller did not tell whether it fired the pulse. " +
        "no probe = the frame probe is unavailable (camera pipe parked) — not a failure; re-run with the preview open." +
        testedAt(r.at),
    };
  return r.L.hw === "ok" && r.R.hw === "ok"
    ? {
        text: "OK · sw+hw trigger",
        tone: "ok",
        title:
          "Both fovea cameras produced a frame from a software AND a hardware trigger — the trigger input chain is healthy. " +
          "The strobe-return line (camera Line2) is only proven by a live trigger-sync engage." +
          testedAt(r.at),
      }
    : {
        text: "OK · sw trigger",
        tone: "warn",
        title:
          `Both fovea cameras produced a frame from a software trigger; the hardware leg was skipped (${r.hwSkipped ?? "controller disconnected"}).` +
          testedAt(r.at),
      };
});

</script>

<template>
  <UiPanel v-if="variant === 'pair'" class="ui-controls native-controls" title="Fovea Pair" line>
    <template #head>
      <span class="linked" title="Edits apply to both cameras · a change of role unlinks"><UiIcon name="link" :size="12" />L + R</span>
      <template v-if="view && !divergent.length">
        <UiSelect v-if="view.pixel_format_options?.length" v-bind="format" @update:model-value="changePixelFormat($event!)" />
        <StateGlyph :class="{ hidden: !formatBusy }" state="pending" :title="FORMAT_BUSY" />
        <div v-if="pair" class="trigger">
          <span class="label">Trigger</span>
          <UiButton
            :pending="testing" :disabled="formatBusy || unifyBusy"
            title="Fires a real software then hardware trigger on both fovea cameras and checks a frame arrives. Briefly pauses the previews."
            @click="runTriggerTest"
          >Test triggers</UiButton>
          <span
            class="verdict"
            role="status"
            aria-live="polite"
            :class="triggerReadout.tone"
            :title="`${triggerReadout.text} · ${triggerReadout.title}`"
          >{{ triggerReadout.text }}</span>
          <span v-if="pair.budget" class="budget" :title="budgetTitle">≤ {{ pair.budget.maxRateHz.toFixed(1) }} Hz</span>
        </div>
      </template>
    </template>
    <!-- Divergent pair: explicit unify choice before any linked edit. -->
    <div v-if="view && divergent.length" class="unify">
      <StateGlyph state="decide" :title="`The cameras differ in: ${divergentLabels}\nNothing is overwritten until you pick a side`" />
      <UiButton :pending="unifyBusy" title="Copy the left camera's settings onto the right camera"
        @click="unify(pair!.left)">Use Left settings</UiButton>
      <UiButton :pending="unifyBusy" title="Copy the right camera's settings onto the left camera"
        @click="unify(pair!.right)">Use Right settings</UiButton>
    </div>
    <div v-else-if="view" class="parameters">
      <ParameterRow v-for="c in available" :key="c.key" :parameter="c" />
    </div>
  </UiPanel>

  <section v-else class="camera ui-controls native-controls">
    <StreamView class="stream" :title="view?.description ?? 'Camera'" :feed="framePayload" width="100%" theme="white">
      <template #lead>
        <Badge :color="view?.role && THEME[view.role]" :title="view?.role ? ROLE[view.role] : 'Unassigned camera'">{{ view?.role ?? "–" }}</Badge>
      </template>
      <template #title><span class="serial" :title="`Serial ${serial}`">{{ serial }}</span></template>
    </StreamView>

    <div v-if="view" class="rows settings">
      <UiRow label="Role">
        <template #mark>
          <StateGlyph v-if="variant === 'linked'" state="idle" icon="link" title="Controlled by Fovea Pair" />
          <StateGlyph v-else :class="{ hidden: !pairBlocked }" state="warning" :title="pairBlocked ?? undefined" />
        </template>
        <UiSelect v-model="role" :label="`Role for camera ${serial}`" :options="ROLE_OPTIONS"
          :title="variant === 'linked'
            ? 'Tell the stereo and tracking apps which position this camera occupies; changing it unlinks the Fovea Pair'
            : 'Tell the stereo and tracking apps which position this camera occupies. Assigning both Fovea Left and Fovea Right links those two cameras into the Fovea Pair panel.'" />
      </UiRow>

      <!-- Linked L/R column: read-only values + Role (editing Role unlinks). -->
      <div v-if="variant === 'linked'" class="rows" title="Read-only — edit exposure, gain, black level, and pixel format in the Fovea Pair panel. Change Role to unlink.">
        <UiRow v-if="view.pixel_format" label="Pixel Format" aligned><template #value>{{ view.pixel_format }}</template></UiRow>
        <UiRow v-for="c in available" :key="c.key" :label="c.label" aligned>
          <template #value>{{ c.readout() }}{{ c.manual() ? "" : " (auto)" }}</template>
        </UiRow>
      </div>

      <template v-else>
        <UiRow v-if="view.pixel_format_options?.length" label="Pixel Format">
          <template #mark><StateGlyph :class="{ hidden: !formatBusy }" state="pending" :title="FORMAT_BUSY" /></template>
          <UiSelect v-bind="format" @update:model-value="changePixelFormat($event!)" />
        </UiRow>
        <ParameterRow v-for="c in available" :key="c.key" :parameter="c" />
        <UiButton class="reset-config" variant="danger"
          title="Reset this camera to auto (run once), clear its role, and erase its saved configuration" @click="reset">Reset Config</UiButton>
      </template>
    </div>
  </section>
</template>

<style scoped lang="scss">
.camera { min-inline-size: 0; }
.stream { aspect-ratio: 4 / 3; }
.serial { color: var(--text-faint); font-size: var(--fs-label); font-variant-numeric: tabular-nums; }

.rows { display: grid; gap: var(--sp-2); }
.settings { margin-block-start: var(--sp-4); }
.parameters {
  display: grid;
  grid-template-columns: repeat(3, var(--tile));
  gap: var(--sp-2) var(--sp-8);
}
.reset-config { justify-self: end; }
.hidden { visibility: hidden; }

.linked { display: inline-flex; align-items: center; gap: var(--sp-4); color: var(--accent-bright); font-size: var(--fs-label); }
.unify { display: flex; align-items: center; gap: var(--sp-4); }

// Over the last column of cameras.
.trigger {
  display: flex;
  align-items: center;
  gap: var(--sp-4);
  position: absolute;
  inset-inline-start: calc(2 * (var(--tile) + var(--sp-8)));
  inline-size: var(--tile);

  .label { color: var(--text-muted); font-size: var(--fs-label); }
  .budget { white-space: nowrap; margin-inline-start: auto; font-variant-numeric: tabular-nums; }
}
.verdict {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--fs-label);

  &.muted { color: var(--text-muted); }
  &.ok { color: var(--ok); }
  &.warn { color: var(--warn); }
  &.danger { color: var(--danger-text); }
}
</style>
