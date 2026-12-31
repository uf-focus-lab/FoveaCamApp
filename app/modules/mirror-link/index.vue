<!-- -------------------------------------------------
Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
This source code is licensed under the MIT license.
You may find the full license in project root directory.
--------------------------------------------------- -->
<!--
  MirrorLink — a thin client over the `mirror-link` session: drag the wide view
  to place the scan center, converge with
  verge/shift (or Auto Vergence), and run the scan pattern set in the Scan
  Pattern pane — a Ring, Snake, or Sawtooth scan whose exposure
  windows trigger the foveas. Renders frames, overlays telemetry, drives state; no core /
  camera / calibration access.
  Behavior spec: docs/spec/application/mirror-link.md.
-->
<script lang="ts">
let nextPsfRequestId = Date.now();
</script>

<script setup lang="ts">
import { snapshotDecoderArtifacts } from "@lib/decoder-export";
import { captureJsonReplacer } from "@lib/capture-preview";
import { computed, nextTick, onBeforeUnmount, onUnmounted, ref, useTemplateRef, watch } from "vue";
import type { CheckerPoint } from "@lib/checker-decoder";
import { chipGridDecoderCells } from "@lib/chip-grid-geometry";
import type { DecoderCell, DecoderCellId, DecoderInspectionRequest } from "@lib/decoder-inspection";
import { pointInDecoderCell } from "@lib/decoder-psf";
import type { Pos } from "@lib/eyes";
import { isHalt, type StatusView } from "@lib/motion-status";
import { waitingForCameras } from "@src/components/not-ready";
import { ROLE, THEME } from "@lib/camera-config";
import { useFrames, useSession, usePipeView } from "@lib/orchestrator/client";
import { nodeId } from "@lib/orchestrator/graph-contract";
import { useStalled } from "@src/composables/useStalled";
import { useLocalEcho, usePatched, withinPixel } from "@src/composables/liveInput";
import { steadyFields } from "@src/composables/steady";
import { useMirrorVoltRange, useOutputOff } from "@src/components/controller-session";
import Capture from "@src/capture";
import Recording from "@src/record";
import { captureFeeds } from "@lib/surface/capture";
import { surface } from "@lib/surface/client";
import StreamView from "@src/components/StreamView.vue";
import MirrorPad from "@src/components/MirrorPad.vue";
import PosPad from "@src/components/PosPad.vue";
import Line2D from "@src/components/Line2D.vue";
import FrameCursor from "@src/components/FrameCursor.vue";
import UiButton from "@src/ui/UiButton.vue";
import UiLinkToggle from "@src/ui/UiLinkToggle.vue";
import UiIcon from "@src/ui/UiIcon.vue";
import UiPanel from "@src/ui/UiPanel.vue";
import UiRow from "@src/ui/UiRow.vue";
import UiSegmented from "@src/ui/UiSegmented.vue";
import UiToggle from "@src/ui/UiToggle.vue";
import "@src/ui/native-controls.css";
import RangeSlider from "@src/ui/RangeSlider.vue";
import Drawer from "@src/components/Drawer.vue";
import "@src/layouts/camera-row.css";
import { REPEATING } from "@src/components/vergence-lock";
import MotionStatusTag from "@src/components/MotionStatusTag.vue";
import StateGlyph from "@src/components/StateGlyph.vue";
import { distanceToVerge, vergeToDistance } from "@lib/stereo";
import {
  DEFAULT_VERGENCE_TUNING,
  VERGE_MIN_DISTANCE_MM,
  GAINS,
  type VergenceTuning,
} from "@lib/vergence/tuning";
import RingOverlay from "./RingOverlay.vue";
import ScanZone from "./ScanZone.vue";
import DecoderView from "./DecoderView.vue";
import DecoderFramePointer from "./DecoderFramePointer.vue";
import DecoderPsfPanel from "./DecoderPsfPanel.vue";
import { checkerFailureCaption } from "./decoder-status";
import CheckerSpots from "./CheckerSpots.vue";
import CheckerCaptureControls from "./CheckerCaptureControls.vue";
import SampleGridOverlay from "./SampleGridOverlay.vue";
import RingHistogram from "./RingHistogram.vue";
import ScanOutcome from "./ScanOutcome.vue";
import ScanPatternPane from "./ScanPatternPane.vue";
import ScanShape from "./ScanShape.vue";
import ElementSize from "@lib/element-size";
import { CHECKER_PSF_ASPECT } from "./CheckerIntensityPanel.vue";
import CameraFault from "@src/components/CameraFault.vue";
import { residualTitle } from "./residual";
import { failedCameras, flightTitle, scanRows, shortWindows } from "./scan-status";
import { SCAN_PATTERNS, scanMaxHz } from "./scan-controls";
import { eyeScanPlan, nominalScan } from "./scan-program";
import { mirrorDragInteraction } from "./interaction";
import { AUTO_VERGENCE_TIMEOUT_RANGE, DEFAULT_AUTO_VERGENCE_TIMEOUT_S } from "./vergence-timeout";
import {
  polylinePath,
  ringGeometry,
  strokeFor,
} from "./overlay";
import type { LinearDecoderAlgorithm } from "@lib/chip-grid";
import { mirrorLink, MAX_CHECKER_SAMPLES, type DecoderKind, type EyeDisplayPatch, type ScanMode, type ScanProfile, type ScanTelemetry } from "./contract";
import {
  SCAN_PHASE_RANGE,
  SHIFT_RANGE_DEG,
} from "./scan";

const session = useSession(mirrorLink, "mirror-link");
const { state, telemetry } = session;
/** Scan geometry, republished whole while a drag or an edit moves only part of it. */
const geometry = steadyFields(() => telemetry);
const eyes = ["L", "R"] as const;
type Eye = typeof eyes[number];
let lastScanEye: Eye = "L";
const patternLabel = (mode: ScanMode) => SCAN_PATTERNS.find(option => option.value === mode)?.label ?? "Scan";
const voltRange = useMirrorVoltRange();

// The L/R views bind the session's scan pipes (alternating difference or
// raster stack) while a scan needs one, else the RECTIFY pipes (warped with
// the mirrors' nominal pose, spec §views), else the raw convert pipes. The center view binds the intrinsic undistort pipe, raw fallback
// uncalibrated.
function foveaPipe(side: "L" | "R"): string | null {
  const bound = state.scanPipes?.[side] ?? state.rectifyPipes?.[side];
  if (bound) return bound;
  const serial = state.serials?.[side];
  return serial ? nodeId.convert(serial) : null;
}
const frameL = usePipeView(() => foveaPipe("L"));
const frameR = usePipeView(() => foveaPipe("R"));
const frameC = usePipeView(
  () =>
    state.undistortPipe ??
    (state.serials?.C ? nodeId.convert(state.serials.C) : null),
);

// The frames on screen when Cmd/Ctrl-S is pressed.
new Capture(session, "mirror-link", {
  async source() {
    const [left, center, right] = await captureFeeds([frameL.value, frameC.value, frameR.value]);
    return { left, center, right };
  },
  png16: () => decoderKind("L") === "checker" || decoderKind("R") === "checker",
  artifacts() {
    const readouts = { L: decoderKind("L") === "pixels" ? telemetry.ring.L : null, R: decoderKind("R") === "pixels" ? telemetry.ring.R : null };
    return (snapshot) => snapshotDecoderArtifacts(readouts, snapshot);
  },
  stage: (snapshot) => session.call("stagePreviewCapture", snapshot),
});
new Recording(session, "mirror-link");

// Overlay geometry comes from the wide feed itself — the session never
// publishes a frame size, the pipe already carries it.
const size = computed(() => ({
  width: frameC.value?.shape[1] ?? 0,
  height: frameC.value?.shape[0] ?? 0,
}));
const stroke = computed(() => strokeFor(frameC.value?.shape));

// Wide-view drags place the shared target; each voltage pad aims its own eye.
/** Why a control that commands the session is off. */
const waiting = computed(() => waitingForCameras(telemetry));
const target = useLocalEcho<Pos>(() => telemetry.target, px => session.call("steer", px),
  { same: withinPixel, settleMs: 100 });
const dragInteraction = mirrorDragInteraction({
  isScanning: () => telemetry.scan !== null,
  steer: (px) => { if (telemetry.ready) target.value = px; },
  finishSteer: () => { if (telemetry.ready) void session.call("finishSteer", undefined); },
});
onBeforeUnmount(dragInteraction.cancel);
function steerEye(side: "L" | "R", pos: { x: number; y: number } | null) {
  if (!pos || !telemetry.ready) return;
  void session.call("steerEye", { side, pos });
}

const drawer_height = ref(0);
/** A scan's plot over its three lines of numbers, in half of a width; and the least worth giving a decoder's picture. */
const outcomeHeight = (width: number) => (width - 26) / 2 * 137 / 360 + 52;
const DECODER_MIN_PX = 64;
const vergencePanel = ref<HTMLElement | null>(null);
const vergencePanelHeight = ref(0);
const vergenceOpen = ref(false);
const vergenceSettingsButton = ref<InstanceType<typeof UiButton> | null>(null);
/** The place of the vergence settings in an open drawer, where they stand for its other page. */
const vergencePage = ref<HTMLElement | null>(null);
/** What the drawer, or the vergence settings alone, take from the page. */
const taken = computed(() => drawer_height.value + (vergenceOpen.value && !vergencePage.value ? vergencePanelHeight.value : 0));
const vergencePanelSize = new ResizeObserver(() => { vergencePanelHeight.value = vergencePanel.value?.offsetHeight ?? 0; });
watch(vergencePanel, (panel) => { vergencePanelSize.disconnect(); if (panel) vergencePanelSize.observe(panel); });
onUnmounted(() => vergencePanelSize.disconnect());
function onVergenceKey(event: KeyboardEvent) { if (event.key === "Escape") { event.preventDefault(); closeVergenceSettings(); } }
watch(vergenceOpen, (open) => { if (open) window.addEventListener("keydown", onVergenceKey); else window.removeEventListener("keydown", onVergenceKey); });
onUnmounted(() => window.removeEventListener("keydown", onVergenceKey));
function toggleVergenceSettings() {
  if (vergenceOpen.value) { closeVergenceSettings(); return; }
  vergenceOpen.value = true;
  void nextTick(() => vergencePanel.value?.querySelector<HTMLButtonElement>(".close")?.focus());
}
function closeVergenceSettings() {
  vergenceOpen.value = false;
  void nextTick(() => vergenceSettingsButton.value?.$el.focus());
}
function profileProxy(side: "L" | "R"): ScanProfile {
  return new Proxy({} as ScanProfile, {
    get: (_, key) => state.scan_profiles[state.scan_synced ? "L" : side][key as keyof ScanProfile],
    set: (_, key, value) => {
      patchScanProfile(side, { [key]: value });
      return true;
    },
  });
}
function patchScanProfile(side: Eye, patch: Partial<ScanProfile>) {
  lastScanEye = side;
  if (state.scan_synced) {
    const next = { ...state.scan_profiles.L, ...patch };
    state.scan_profiles = { L: next, R: { ...next } };
  } else state.scan_profiles = { ...state.scan_profiles, [side]: { ...state.scan_profiles[side], ...patch } };
}
function resetZigzagAmplitude(side: Eye, axis: 0 | 1) {
  if (!telemetry.ready) return;
  lastScanEye = side;
  void session.call("resetZigzagAmplitude", { side, axis });
}
function hasZigzag(side: Eye): boolean {
  const profile = state.scan_profiles[side];
  return profile.scan_mode === "zigzag" || telemetry.scan_eyes[side]?.mode === "zigzag";
}
function decoderKind(side: Eye): DecoderKind | null {
  if (hasZigzag(side)) return null;
  const options = state.decoder_eyes[side];
  return options.enabled ? options.kind ?? "pixels" : null;
}
const decoderOptions = [
  { value: "pixels", label: "Pixels" },
  { value: "checker", label: "Checker" },
] as const;
const algorithmOptions = [
  { value: "adaptive", label: "Adaptive" },
  { value: "original", label: "Original" },
] as const;
function setAlgorithm(side: Eye, algorithm: LinearDecoderAlgorithm | null) {
  if (algorithm) state.decoder_eyes = {
    ...state.decoder_eyes, [side]: { ...state.decoder_eyes[side], algorithm },
  };
}
function setDecoder(side: Eye, kind: DecoderKind | null) {
  const current = state.decoder_eyes[side];
  state.decoder_eyes = {
    ...state.decoder_eyes,
    [side]: { ...current, kind: kind ?? current.kind, enabled: kind !== null },
  };
}
function decoderView(side: "L" | "R") {
  return computed({ get: () => state.decoder_eyes[side].view, set: value => { state.decoder_eyes = { ...state.decoder_eyes, [side]: { ...state.decoder_eyes[side], view: value } }; } });
}
const sampleGridL = ref(false), sampleGridR = ref(false);
const matrixHover = ref<Record<Eye, DecoderCellId | null>>({ L: null, R: null });
const frameHover = ref<Record<Eye, CheckerPoint | null>>({ L: null, R: null });
watch(() => drawer_height.value > 0, () => {
  matrixHover.value = { L: null, R: null };
});
/** Under the scan controls, what the window has left: with the drawer shut it shows the scans, and with more the decoders. */
const roomElement = ref<HTMLElement | null>(null);
const room = new ElementSize(roomElement);
/** The same with the drawer shut: a window with room for the decoders keeps them and the scans on the stage. */
const stageElement = ref<HTMLElement | null>(null);
const stage = new ElementSize(stageElement);
const full = computed(() => stage.height >= outcomeHeight(stage.width) + DECODER_MIN_PX);
const scansOnStage = computed(() => full.value || drawer_height.value === 0 && room.height >= outcomeHeight(room.width));
const checkerPsfVisible = computed(() => (full.value || drawer_height.value > 0 && !vergenceOpen.value) && eyes.some(side => decoderKind(side) === "checker"));
watch([checkerPsfVisible, () => telemetry.ready], ([visible, ready]) => {
  if (ready) void session.call("setDecoderPsfVisible", { visible }).catch(() => {});
}, { immediate: true });
onBeforeUnmount(() => { if (telemetry.ready) void session.call("setDecoderPsfVisible", { visible: false }).catch(() => {}); });
function sampleReadout(side: "L" | "R") {
  const blocked = ref<import("@lib/chip-grid").ChipGridReadout>();
  watch(() => foveaPipe(side), () => { blocked.value = telemetry.ring[side]?.grid; });
  return computed(() => {
    const readout = telemetry.ring[side], grid = readout?.grid;
    const frame = side === "L" ? frameL.value : frameR.value;
    const source = readout?.source, mode = eyeMode(side);
    if (!grid || grid === blocked.value || decoderKind(side) !== "pixels" || !scanning.value || !source || source.role !== side || source.scanMode !== (mode === "ellipse" ? "ring" : mode)) return null;
    if (grid.geometry?.width !== frame?.shape[1] || grid.geometry?.height !== frame?.shape[0]) return null;
    return grid;
  });
}
const sampleReadoutL = sampleReadout("L"), sampleReadoutR = sampleReadout("R");
const decoderViewL = decoderView("L"), decoderViewR = decoderView("R");
function scanControlLimit(side: "L" | "R") {
  return scanMaxHz(telemetry.scan_max_hz, state.scan_synced, side);
}
function eyeMode(side: "L" | "R") { return telemetry.scan_eyes[side]?.mode ?? state.scan_profiles[side].scan_mode; }
const ringViewed = (side: Eye) => state.decoder_eyes[side].view !== "off" && eyeMode(side) === "ellipse";
const frameOf = (side: Eye) => side === "L" ? frameL.value : frameR.value;
function decoderStage(side: "L" | "R") { const view = state.decoder_eyes[side].view; return view === "off" ? "polar" : view; }
const frameByEye = { L: frameL, R: frameR };
const streamByEye = {
  L: useTemplateRef<InstanceType<typeof StreamView>>("leftStream"),
  R: useTemplateRef<InstanceType<typeof StreamView>>("rightStream"),
};
function checkerSupported(side: Eye) {
  const profile = state.scan_profiles[side];
  return profile.scan_mode === "sawtooth";
}
function checkerReadout(side: Eye) {
  const readout = telemetry.checker[side];
  const frame = frameByEye[side].value;
  return decoderKind(side) === "checker" && checkerSupported(side) && scanning.value &&
    readout?.source.width === frame?.shape[1] && readout?.source.height === frame?.shape[0] ? readout : null;
}
const checkerReadouts = computed(() => ({ L: checkerReadout("L"), R: checkerReadout("R") }));
function checkerReason(side: Eye) {
  if (!checkerSupported(side)) return "Sawtooth scan required";
  if (!scanning.value) return "Scan is idle";
  const readout = checkerReadouts.value[side];
  if (!readout) return "Waiting for frame";
  if (!readout.ok) return checkerFailureCaption(readout.reason);
}
const pixelGrids = { L: sampleReadoutL, R: sampleReadoutR };
function cellsForEye(side: Eye) {
  return computed<DecoderCell[]>(() => {
    if (decoderKind(side) === "checker") return checkerReadouts.value[side]?.cells ?? [];
    const grid = pixelGrids[side].value;
    return grid ? chipGridDecoderCells(grid) : [];
  });
}
const decoderCells = { L: cellsForEye("L"), R: cellsForEye("R") };

function cellAtFrame(side: Eye, point: CheckerPoint): DecoderCellId | null {
  const position = decoderKind(side) === "checker" ? { x: point.x - 0.5, y: point.y - 0.5 } : point;
  const cell = decoderCells[side].value.find(cell => pointInDecoderCell(position, cell.polygon));
  return cell ? { row: cell.row, column: cell.column } : null;
}
function hoveredCell(side: Eye) {
  const point = frameHover.value[side];
  return point ? cellAtFrame(side, point) : decoderKind(side) === "pixels" ? matrixHover.value[side] : null;
}
const hoveredL = computed(() => hoveredCell("L"));
const hoveredR = computed(() => hoveredCell("R"));
const hoveredByEye = { L: hoveredL, R: hoveredR };
const psfRequestIds = ref({ L: 0, R: 0 });
for (const side of eyes) {
  const focus = () => checkerPsfVisible.value && decoderKind(side) === "checker" ? hoveredByEye[side].value : null;
  watch([() => focus()?.row, () => focus()?.column], ([row, column]) => {
    const selectedCell = row === undefined || column === undefined ? null : { row, column };
    const requestId = psfRequestIds.value[side] = ++nextPsfRequestId;
    if (telemetry.ready) void session.call("setDecoderPsfFocus", { side, selectedCell, requestId }).catch(() => {});
  }, { flush: "sync" });
}

const inspectionClicks = { L: 0, R: 0 };
let inspectorAvailable = true;
onUnmounted(() => { inspectorAvailable = false; });
async function inspectDecoder(side: Eye, selectedCell: DecoderCellId | null, event: MouseEvent) {
  if (!telemetry.ready) return;
  const both = event.metaKey || event.ctrlKey;
  const requests: Partial<Record<Eye, DecoderInspectionRequest>> = {};
  const clicks: Partial<Record<Eye, number>> = {};
  for (const eye of both ? eyes : [side]) {
    const frame = await streamByEye[eye].value?.snapshotDisplayedFrame();
    if (!frame) continue;
    const kind = decoderKind(eye) ?? state.decoder_eyes[eye].kind ?? "pixels";
    const readout = kind === "checker" ? checkerReadouts.value[eye]
      : pixelGrids[eye].value ? telemetry.ring[eye] : undefined;
    const decoderSource = readout?.source;
    // The displayed frame and decoder results have independent transport clocks.
    // Keep their provenance separate and use the overlay in the same coordinates.
    const matchingSize = decoderSource?.width === frame.shape[1] && decoderSource?.height === frame.shape[0];
    const cells = matchingSize ? decoderCells[eye].value : [];
    const selected = eye === side && selectedCell &&
      cells.some(cell => cell.row === selectedCell.row && cell.column === selectedCell.column) ? selectedCell : null;
    const { psf: _psf, ...decoder } = readout ?? {};
    const decoderReadout = matchingSize ? JSON.parse(JSON.stringify(decoder, captureJsonReplacer)) : undefined;
    requests[eye] = {
      kind, frame, cells: JSON.parse(JSON.stringify(cells)), selectedCell: selected,
      decoderSource: decoderReadout?.source,
      decoderReadout,
      previewInverted: state.display_profiles[eye].output_invert,
    };
    clicks[eye] = ++inspectionClicks[eye];
  }
  if (!Object.keys(requests).length) return;
  const opened = await session.call("inspectDecoder", { requests });
  if (!inspectorAvailable) return;
  for (const eye of eyes) {
    if (opened[eye] !== undefined && clicks[eye] === inspectionClicks[eye])
      window.foveaBridge.openDebugWindow("mirror-link", eye === "L" ? "decoder-left" : "decoder-right");
  }
}
function patchCheckerCapture(side: Eye, patch: { count?: number; armed?: boolean }) {
  if (!telemetry.ready) return;
  return session.call("setCheckerCapture", { side, ...patch }).catch(() => {});
}
const checkerCount = (side: Eye) => useLocalEcho(() => state.checker_capture[side].count, count => patchCheckerCapture(side, { count }));
const checkerCounts = { L: checkerCount("L"), R: checkerCount("R") };
const profileL = profileProxy("L");
const profileR = profileProxy("R");
const profiles = { L: profileL, R: profileR };
/** The eye's scan follows an edit: its residual and valid window are not final. */
const settling = (side: Eye) => !!telemetry.scan_eyes[side] && telemetry.scan_settling;
function toggleScanSync() { void session.call("setScanLinked", { linked: !state.scan_synced, source: lastScanEye }); }

/** The sliders show what the loop has reached while it runs. */
const verge = usePatched(() => telemetry.vergence_dof?.verge ?? state.verge, (value) => session.patch({ verge: value }));
const shift = usePatched(() => telemetry.vergence_dof?.shift ?? state.shift, (value) => session.patch({ shift: value }));
const distance = computed(() => vergeToDistance(verge.value, state.baseline));
const plusSign = (v: string) => (Number(v) < 0 ? v : "+" + v.replace("-", ""));
const ms = (us: number) => (us / 1000).toFixed(1);

// Gain uses the intersection while linked, and each leased camera's range when split.
type GainMode = "preview" | ScanMode;
let lastDisplayEye: Eye = "L";
function patchDisplay(side: Eye, patch: EyeDisplayPatch) {
  lastDisplayEye = side;
  return session.call("patchDisplayProfile", { side, patch });
}
function toggleDisplaySync() {
  void session.call("setDisplayLinked", { linked: !state.display_synced, source: lastDisplayEye });
}
function gainRange(side: Eye) {
  return state.display_synced ? telemetry.gain_range : telemetry.eye_gain_ranges[side];
}
function gainValue(side: Eye, mode: GainMode) {
  const profile = state.display_profiles[side];
  return mode === "preview" ? profile.preview_gain : profile.scan_gains[mode];
}
function gainDisabled(side: Eye, mode: GainMode) {
  const range = gainRange(side);
  return !telemetry.ready || range.min === range.max || gainValue(side, mode) === null;
}
function gainModel(side: Eye, mode: GainMode) {
  return useLocalEcho(() => {
    const { min, max } = gainRange(side);
    return Math.min(max, Math.max(min, gainValue(side, mode) ?? min));
  }, value => gainDisabled(side, mode) ? undefined
    : patchDisplay(side, mode === "preview" ? { preview_gain: value } : { scan_gains: { [mode]: value } }));
}
const gainModels = (side: Eye) => ({
  preview: gainModel(side, "preview"), ellipse: gainModel(side, "ellipse"),
  zigzag: gainModel(side, "zigzag"), sawtooth: gainModel(side, "sawtooth"),
} satisfies Record<GainMode, unknown>);
const gains = { L: gainModels("L"), R: gainModels("R") };
/** The two gain sliders of an eye, on the page and in the menu of its picture. */
const gainRows = (side: Eye) => (["preview", state.scan_profiles[side].scan_mode] as GainMode[]).map((mode) => {
  const { min, max } = gainRange(side), disabled = gainDisabled(side, mode), model = gains[side][mode];
  const name = mode === "preview" ? "Preview Gain" : "Scan Gain";
  return {
    mode, name, readout: disabled ? "—" : model.value.toFixed(1) + " dB",
    slider: {
      modelValue: model.value, "onUpdate:modelValue": (value: number) => { model.value = value; },
      "aria-label": `${side} ${name}`, tickMarks: "both" as const, min, max, step: 0.1, disabled,
      title: mode === "preview" ? "Gain while previewing" : `Gain during ${patternLabel(mode)} scans`,
    },
  };
});
// --- scan (spec §lifecycle, §scan-patterns) ---------------------------------
const scanning = computed(() => telemetry.scan !== null);
/** The scan command in flight. */
const scanCall = ref<"startScan" | "stopScan" | null>(null);
const starting = computed(() => !scanning.value && scanCall.value !== "stopScan" &&
  (scanCall.value === "startScan" || telemetry.scan_preparing));
const stoppable = computed(() => scanning.value || starting.value);
const preparing = computed(() => starting.value || telemetry.scan_preparing);
const flying = computed(() => eyes.flatMap(side => {
  const eye = telemetry.scan_eyes[side];
  return eye ? [{ side, residual: eye.residual }] : [];
}));

/** The run's exposure records and residuals, for the status hover (spec §actuation). */
const exposureDetail = computed(() => {
  const m = telemetry.perf.motion;
  const n = m.exposures;
  return [flightTitle(telemetry.scan_eyes, scanModeLabel),
    `Exposures ${n.ok} ok · ${n.late} late · ${n.missed} missed · ${n.other} other · lateness ${m.lateness_us.toFixed(0)} µs`,
    ...flying.value.map(({ side, residual }) => `${side} ${residualTitle(residual)}`)].join("\n");
});

/** One eye's applied exposure for the scan hovers (spec §views): on
 *  TriggerWidth the trigger pulse IS the exposure (the window's length) — the
 *  scan's mode, or an eye whose `exposure_us` is the contract's TriggerWidth
 *  0 — and Timed prints the applied ms. */
const eyeExposure = (t: ScanTelemetry, side: "L" | "R") =>
  t.exposure_mode === "TriggerWidth" || t.exposure_us[side] === 0
    ? "trigger pulse"
    : `${ms(t.exposure_us[side])} ms`;
const scanModeLabel = (t: ScanTelemetry) => patternLabel(t.mode);

const flightRows = computed(() => scanRows(telemetry.scan_eyes, scanModeLabel, telemetry.stream_faults));
const shortRows = computed(() => shortWindows(telemetry.scan_eyes, scanModeLabel, telemetry.stream_faults));
const scanSettling = computed(() => eyes.some(settling));
const toneOf = ({ state }: StatusView) => state === "fault" ? "fault" : "warn";
const isMarked = (tone: string) => tone === "warn" || tone === "fault";
const scanSummary = computed<{ text: string; tone: string; title: string }>(
  () => {
    if (starting.value) return { text: "preparing", tone: "muted", title: "Planning the mirror path" };
    const t = telemetry.scan;
    if (t) {
      const text = flightRows.value.map(row => row.join(" ")).join("\n");
      const motion = telemetry.perf.motion;
      const p = motion.exposures;
      // `stalled` = no OK exposure for ten periods (a cable coming loose after
      // N good exposures); a run that never answered says so instead.
      const silent = motion.stalled || (p.ok === 0 && p.late + p.missed + p.other > 0);
      const stall = silent && (p.ok > 0 ? "No exposure for ten periods" : "No exposure this run");
      const exposure = `${t.exposure_mode === "Timed" ? "Timed exposure" : "Exposure"} L ${eyeExposure(t, "L")} · R ${eyeExposure(t, "R")}`;
      const lines = (...first: (string | false)[]) => [...first, ...shortRows.value, exposure, exposureDetail.value].filter(Boolean).join("\n");
      if (t.mismatch)
        return {
          text,
          tone: "warn",
          title: lines(`Exposure mismatch · ${t.mismatch_reason?.replace(/\.\s*$/, "") || "windows not supported"}`, stall,
            `Max frame rate L ${t.frame_rate.L.toFixed(1)} Hz · R ${t.frame_rate.R.toFixed(1)} Hz`),
        };
      if (stall) return { text, tone: "warn", title: lines(stall) };
      const healthy = flying.value.filter(({ side }) => !telemetry.stream_faults[side]);
      return {
        text,
        tone: scanSettling.value ? "muted" : healthy.every(({ residual }) => residual.clean) ? "ok" : "warn",
        title: lines(scanSettling.value && "Settling"),
      };
    }
    // A latched block (spec §lifecycle): a Start refusal or a scan stopped
    // under the operator — never re-evaluated, so the hover says how to.
    const reason = telemetry.scan_blocked;
    const requestedSummary = (side: 'L' | 'R') => {
      const p = state.scan_profiles[side];
      const plan = nominalScan(eyeScanPlan(p));
      const count = plan.windows.length;
      return `${side} ${patternLabel(p.scan_mode)} · ${count} trigger${count === 1 ? '' : 's'} per ${(plan.periodUs / 1000).toFixed(1)} ms`;
    };
    if (reason)
      return { text: halted.value ? "idle" : `idle — ${reason.text}`, tone: halted.value ? "muted" : toneOf(reason), title: `${reason.title} · Start re-checks` };
    return {
      text: "idle",
      tone: "muted",
      title: `${requestedSummary('L')}\n${requestedSummary('R')}`,
    };
  },
);
/** Shown over both eyes, and so not again beside the buttons. */
const halted = computed(() => (isHalt(telemetry.scan_blocked) ? telemetry.scan_blocked : null));
const outputOff = useOutputOff();
/** The pad itself says that the output is off. */
const haltTag = computed(() => outputOff.value ? null : halted.value);
const wideStalled = useStalled(() => telemetry.ready, () => surface.framesOf(frameC.value));
const scanStatus = computed(() => {
  const summary = scanSummary.value;
  if (wideStalled.value && !telemetry.stream_faults.C && summary.tone !== "fault")
    return { text: telemetry.scan ? summary.text : "No wide frames", tone: "warn", title: `No wide frames\n${summary.title}` };
  return summary;
});
const failed = computed(() => failedCameras(telemetry.stream_faults));
const scanGlyph = computed(() => preparing.value || scanStatus.value.tone === "muted" ? "pending" : scanStatus.value.tone === "fault" ? "fault" : "warning");
const scanMarked = computed(() => preparing.value || scanSettling.value || isMarked(scanStatus.value.tone) || shortRows.value.some(Boolean));
const flightShown = computed(() => !starting.value && telemetry.scan !== null);
/** The lines of the running scan; an eye whose camera failed says so on its own. */
const flightLines = computed(() => {
  const lines = flightRows.value.map((row, i) => ({ row, short: shortRows.value[i], lost: undefined as { role: string; title: string } | undefined }));
  for (const lost of failed.value) if (lost.role !== "C") lines.splice(lost.role === "L" ? 0 : lines.length, 0, { row: [], short: null, lost });
  return lines;
});
/** The failed cameras that no line of the scan names. */
const failedApart = computed(() => failed.value.filter(({ role }) => !flightShown.value || role === "C"));

// The path asked for in volt space, closed back onto its first point for the
// ellipse so the pad's polyline reads as a loop; the sawtooth and snake
// stay open (spec §views). Whether to close comes from the session WITH the
// path (`scan_path_closed`), so a mode/ratio write in flight never pairs the
// old path with the new rule. Empty stays empty.
const closedPath = computed(() => geometry.scan_path_closed);
const closeIf = (path: readonly Pos[]): Pos[] =>
  closedPath.value && path.length > 1 ? [...path, path[0]] : [...path];
const scanPath = computed(() => ({
  L: closeIf(geometry.scan_path.L),
  R: closeIf(geometry.scan_path.R),
}));

// The same path and its exposed windows in wide px, for the center view.
const pathD = computed(() =>
  polylinePath(geometry.scan_path_px, closedPath.value),
);
const flownD = computed(() => polylinePath(geometry.scan_flown_px ?? [], false));
const windowDs = computed(() =>
  geometry.scan_window_px.map((w) => polylinePath(w, false)),
);

/** A Stop during a start cancels it; the second click of a double click does nothing. */
async function toggleScan(event: MouseEvent): Promise<void> {
  if (scanCall.value === "stopScan" || event.detail > 1) return;
  const call = scanning.value || starting.value ? "stopScan" : "startScan";
  scanCall.value = call;
  try {
    await session.call(call, undefined);
  } finally {
    if (scanCall.value === call) scanCall.value = null;
  }
}

// Chromium suppresses hover on a DISABLED button, so the explanation rides the
// ROW instead.
const scanHint = computed(() => {
  if (waiting.value) return waiting.value;
  return stoppable.value
    ? "Stop the scan and restore the camera settings"
    : outputOff.value?.title ?? "Start the scan";
});
// --- auto vergence (spec §targeting) ----------------------------------------
// The SAME fovea-into-wide template-match loop Disparity Scope runs: engage it
// and the two foveas converge on whatever the wide view is aimed at, driving
// Verge Distance + Vertical Shift as they go.
const engaged = computed(() => state.auto_vergence);
const verging = ref(false);
async function toggleVergence(): Promise<void> {
  if (verging.value) return;
  verging.value = true;
  try {
    if (engaged.value) await session.call("stopVergence", undefined);
    else await session.call("startVergence", undefined);
  } finally {
    verging.value = false;
  }
}
// A Verge/Shift slider is under the pointer: what the loop reaches must
// not yank a fully-controlled knob mid-drag (spec §targeting). RangeSlider
// tracks the drag on a WINDOW listener and never captures the pointer, so the
// release can land anywhere on screen — listen for it where it will arrive.
let dofHeld = false;
function releaseDof(): void {
  if (!dofHeld) return;
  dofHeld = false;
  window.removeEventListener("pointerup", releaseDof);
  window.removeEventListener("pointercancel", releaseDof);
  window.removeEventListener("blur", releaseDof);
  if (telemetry.ready) void session.call("holdDof", false);
}
function holdDof(): void {
  if (dofHeld || !telemetry.ready) return;
  dofHeld = true;
  window.addEventListener("pointerup", releaseDof);
  window.addEventListener("pointercancel", releaseDof);
  window.addEventListener("blur", releaseDof);
  void session.call("holdDof", true);
}
onUnmounted(releaseDof);
/** While the loop drives them, the two DOF sliders read as loop-owned — never
 *  disabled: a drag hands the loop a new starting point. */
const dofSliderColor = computed(() =>
  engaged.value ? "var(--accent-bright)" : "currentColor",
);
const dofTitle = (what: string) => engaged.value ? `${what} · Auto Vergence continues from a drag` : what;

const vergenceHint = computed(() =>
  waiting.value ?? (engaged.value
    ? "Stop and hold the verge and shift reached"
    : "Converge both foveas on the wide view's target"),
);

/** `hold: match ambiguous` says it already. */
const repeating = computed(() => engaged.value && telemetry.vergence_repeating && telemetry.vergence_status !== "hold: match ambiguous");

const vergenceStatus = computed<{ text: string; tone: string; title: string }>(
  () => {
    const text = telemetry.vergence_status;
    const reason = telemetry.vergence_blocked;
    if (!engaged.value)
      return reason
        ? { text: isHalt(reason) ? "off" : `off — ${reason.text}`, tone: isHalt(reason) ? "muted" : toneOf(reason), title: reason.title }
        : { text: "off", tone: "muted", title: vergenceHint.value };
    const halt = telemetry.scan_blocked;
    if (halt && isHalt(halt)) return { text: halt.text, tone: toneOf(halt), title: halt.title };
    const score = (m: { score: number } | null): string =>
      m ? m.score.toFixed(2) : "—";
    const scores = `L ${score(telemetry.vergence_places.L)} · R ${score(telemetry.vergence_places.R)}`;
    const min = `(min ${state.tuning.min_score.toFixed(2)})`;
    if (text === "tracking")
      return { text, tone: "ok", title: `Match confidence ${scores} ${min}.` };
    if (text === "paused: scanning")
      return {
        text,
        // Its own tone: a deliberate, expected pause — not a fault, not "off".
        tone: "ok dim",
        title:
          "Held while the scan runs",
      };
    if (text === "no calibration")
      return {
        text,
        tone: "warn",
        title:
          "The wide camera has no undistort calibration",
      };
    return {
      text,
      tone: "warn",
      title: `${text} — match confidence ${scores} ${min}.`,
    };
  },
);

// --- the shared vergence tuning block (identical to Disparity Scope) ---------
function setTuning<K extends keyof VergenceTuning>(
  key: K,
  value: VergenceTuning[K],
): void {
  state.tuning = { ...state.tuning, [key]: value };
}
function resetGains(): void {
  const { pan, depth, v_shift } = DEFAULT_VERGENCE_TUNING;
  state.tuning = { ...state.tuning, pan, depth, v_shift };
}
const minScore = computed<number>({
  get: () => state.tuning.min_score,
  set: (v) => setTuning("min_score", v),
});
/** The places the two eyes go by, in px of the wide picture. */
const matchMarkers = computed(() =>
  (["L", "R"] as const).flatMap((side) => {
    const place = telemetry.vergence_places[side];
    return place ? [{ side, color: THEME[side], x: place.x, y: place.y }] : [];
  }),
);

/** The verge slider's near end IS the controller's saturation limit. */
const vergeLimit = computed(() =>
  distanceToVerge(VERGE_MIN_DISTANCE_MM, state.baseline),
);

// --- ring histogram views (spec §ring-views) --------------------------------
const RING_VIEW_OPTIONS = [
  { value: "off", label: "Off" },
  { value: "polar", label: "Polar" },
  { value: "binary", label: "Binary" },
  { value: "segments", label: "Segments" },
] as const;
const { "ring-L": stripL, "ring-R": stripR } = useFrames(session, [
  "ring-L",
  "ring-R",
]);
const RING_VIEW_TITLE =
  "What the decoder sees, per eye: the polar image of the annulus, the " +
  "normalized ring with its threshold, or the decoded frame boundaries. " +
  "Segments enables MirrorLink packet decoding for this eye. All views use the same optical grid.";
function rectifyTitle(side: Eye) {
  return waiting.value ?? (state.display_profiles[side].rectify && !state.rectifyPipes[side]
    ? "Rectification unavailable for this camera setup."
    : "Rectify the fovea image using the nominal mirror pose.");
}

// Annotations are drawn in FOVEA FRAME px. The stroke scalar is hoisted per eye
// so a new frame with unchanged dims does NOT invalidate the geometry: the
// overlay then recomputes only when the readout itself changes.
const sL = computed(() => strokeFor(frameL.value?.shape));
const sR = computed(() => strokeFor(frameR.value?.shape));

const ringL = computed(() =>
  ringGeometry(decoderKind("L") === "pixels" && scanning.value && eyeMode("L") === "ellipse" ? telemetry.ring.L : null, sL.value),
);
const ringR = computed(() =>
  ringGeometry(decoderKind("R") === "pixels" && scanning.value && eyeMode("R") === "ellipse" ? telemetry.ring.R : null, sR.value),
);

const ellipsis = (t: string) => (t.length > 12 ? t.slice(0, 12) + "…" : t);
// The kernel samples θ = 2πi/N with y DOWN (image coords), so a rising sample
// index runs CLOCKWISE on screen.
const directionOf = (reverse: boolean | undefined) =>
  reverse ? "counter-clockwise" : "clockwise";

/** The compact row under each fovea view: the decode, or why it dropped. */
function ringStatus(side: "L" | "R"): {
  text: string;
  tone: string;
  title: string;
} {
  // Mounted only while the reader is on (no `off` branch); the strip's
  // caption uses the same `idle` / `reading…` (spec §views).
  const r = decoderKind(side) === "pixels" && scanning.value && eyeMode(side) === "ellipse" ? telemetry.ring[side] : null;
  if (!r)
    return {
      text: scanning.value ? "reading…" : "idle",
      tone: "muted",
      title: scanning.value
        ? "Waiting for the first fovea frame of the scan."
        : "The ring reader decodes only while the scan is running.",
    };
  if (state.decoder_eyes[side].view !== "segments") {
    const count = r.grid?.rows.reduce((n, row) => n + row.confidences.length, 0) ?? 0;
    return {
      text: count ? `${count} optical cells` : (r.reason ?? "Waiting for grid"),
      tone: "muted",
      title: r.grid?.reason ?? "Select Segments to decode MirrorLink packets.",
    };
  }
  if (r.ok) {
    const text = r.text ?? "";
    const chip =
      r.chipPx === undefined ? "" : ` · ${r.chipPx.toFixed(1)} px/chip`;
    return {
      text: `${text}${chip}`,
      tone: "ok",
      title: `"${text}" · ${r.hex ?? ""} · read ${directionOf(r.reverse)}`,
    };
  }
  // A failure names WHERE it gave up when the read got that far — the bit index
  // is the offline-debugging hook (spec ring-code.md §reader).
  const at = r.bitIndex === undefined ? "" : ` @ bit ${r.bitIndex}`;
  const last = r.last ? ` · last ${ellipsis(r.last.text)}` : "";
  const detail = [
    r.contrast === undefined
      ? null
      : `contrast ${r.contrast.toFixed(2)} (needs 0.15)`,
    r.chipPx === undefined ? null : `${r.chipPx.toFixed(1)} px/chip`,
    r.ridgePx === undefined
      ? null
      : `path ${r.ridgePx.toFixed(1)} px off the fitted circle`,
    r.last ? `last decode "${r.last.text}" · ${r.last.hex}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return {
    text: `${r.reason}${at}${last}`,
    tone: r.last ? "muted" : "warn",
    title: detail || "No frame has decoded on this eye yet.",
  };
}
const statusL = computed(() => ringStatus("L"));
const statusR = computed(() => ringStatus("R"));
</script>

<template>
  <div class="camera-row mirror-workspace" :class="{ full }" :style="{ '--drawer': taken + 'px' }">
    <div ref="stageElement" class="stage-room" aria-hidden="true" />
    <div class="cameras">
      <div class="view eye-view">
        <StreamView
          class="stream"
          ref="leftStream"
          :title="ROLE.L"
          :feed="frameL"
          :invert="state.display_profiles.L.output_invert"
          :theme="THEME.L"
        >
          <template #title>
            <MotionStatusTag :status="haltTag" />
            <span v-if="decoderKind('L') === 'pixels' && eyeMode('L') === 'ellipse'" class="ring-status" :class="statusL.tone" :title="statusL.title">{{ statusL.text }}</span>
          </template>
          <template #suffix><CameraFault role="L" :faults="telemetry.stream_faults" /></template>
          <template #menu>
            <RangeSlider v-for="gain in gainRows('L')" :key="gain.mode" v-bind="gain.slider">
              <span>{{ gain.name }}</span>
              <span>{{ gain.readout }}</span>
            </RangeSlider>
          </template>
          <CheckerSpots v-if="checkerReadouts.L?.ok" :readout="checkerReadouts.L" :hovered="hoveredL" />
          <SampleGridOverlay v-if="scanning && decoderKind('L') === 'pixels'" :readout="sampleReadoutL" :show-grid="eyeMode('L') !== 'ellipse' && sampleGridL" :hovered="hoveredL" :color="THEME.L" />
          <RingOverlay v-if="decoderKind('L') === 'pixels' && eyeMode('L') === 'ellipse'" :view="ringL" :color="THEME.L" />
          <DecoderFramePointer @hover="frameHover.L = $event"
            @inspect="(point, event) => inspectDecoder('L', cellAtFrame('L', point), event)" />
        </StreamView>
      </div>
      <div class="view">
        <StreamView
          class="stream"
          :title="ROLE.C"
          :feed="frameC"
          :theme="THEME.C"
          @mousedown.left.capture="dragInteraction.begin"
          @update:model-value="dragInteraction.update"
          @pointercancel="dragInteraction.cancel"
        >
          <template #suffix><CameraFault role="C" :faults="telemetry.stream_faults" /></template>
          <!-- Scan path: dashed + faint while idle (a preview), solid while
               active; closed for the ellipse, open for the sawtooth and the
               snake. The EXPOSED windows ride on top, emphasized — thicker,
               full opacity — and dashed with it while idle (spec §views). Empty
               uncalibrated. -->
          <ScanZone v-if="geometry.scan_zone_px" :corners="geometry.scan_zone_px"
            :color="THEME.C" :stroke="stroke" :active="scanning" :faint="!!flownD" />
          <path
            v-if="pathD"
            :d="pathD"
            fill="none"
            :stroke="THEME.C"
            :stroke-width="stroke"
            stroke-linejoin="round"
            :stroke-dasharray="scanning && !flownD ? undefined : stroke * 4"
            :opacity="scanning && !flownD ? 0.6 : 0.4"
          />
          <path v-if="flownD" :d="flownD" fill="none" :stroke="THEME.C" :stroke-width="stroke"
            stroke-linejoin="round" opacity="0.8" />
          <path
            v-for="(d, i) in windowDs"
            :key="'w' + i"
            :d="d"
            fill="none"
            :stroke="THEME.C"
            :stroke-width="stroke * 2"
            stroke-linejoin="round"
            :stroke-dasharray="scanning ? undefined : stroke * 4"
          />
          <!-- Where each fovea looks (while scanning, the scan's center) —
               hidden uncalibrated. -->
          <template v-if="state.undistortPipe">
            <circle
              :cx="telemetry.L_PX.x"
              :cy="telemetry.L_PX.y"
              :r="stroke * 2.5"
              fill="none"
              :stroke="THEME.L"
              :stroke-width="stroke"
            />
            <circle
              :cx="telemetry.R_PX.x"
              :cy="telemetry.R_PX.y"
              :r="stroke * 2.5"
              fill="none"
              :stroke="THEME.R"
              :stroke-width="stroke"
            />
          </template>
          <!-- Where each fovea was MATCHED into the wide view while the loop runs
               (spec §targeting): a `hold: match low score` still shows what it
               found, so a wrong lock is visible instead of inferred. -->
          <template v-if="engaged">
            <circle
              v-for="m in matchMarkers"
              :key="m.side"
              :cx="m.x"
              :cy="m.y"
              :r="stroke * 1.5"
              fill="none"
              :stroke="m.color"
              :stroke-width="stroke"
              :stroke-dasharray="stroke * 2"
            />
          </template>
          <FrameCursor
            :cursor="{
              ...target,
              width: size.width,
              height: size.height,
            }"
            :angle="telemetry.target_angle"
            box="dot"
            :color="THEME.C"
          />
        </StreamView>
      </div>
      <div class="view eye-view">
        <StreamView
          class="stream"
          ref="rightStream"
          :title="ROLE.R"
          :feed="frameR"
          :invert="state.display_profiles.R.output_invert"
          :theme="THEME.R"
        >
          <template #title>
            <MotionStatusTag :status="haltTag" />
            <span v-if="decoderKind('R') === 'pixels' && eyeMode('R') === 'ellipse'" class="ring-status" :class="statusR.tone" :title="statusR.title">{{ statusR.text }}</span>
          </template>
          <template #suffix><CameraFault role="R" :faults="telemetry.stream_faults" /></template>
          <template #menu>
            <RangeSlider v-for="gain in gainRows('R')" :key="gain.mode" v-bind="gain.slider">
              <span>{{ gain.name }}</span>
              <span>{{ gain.readout }}</span>
            </RangeSlider>
          </template>
          <CheckerSpots v-if="checkerReadouts.R?.ok" :readout="checkerReadouts.R" :hovered="hoveredR" />
          <SampleGridOverlay v-if="scanning && decoderKind('R') === 'pixels'" :readout="sampleReadoutR" :show-grid="eyeMode('R') !== 'ellipse' && sampleGridR" :hovered="hoveredR" :color="THEME.R" />
          <RingOverlay v-if="decoderKind('R') === 'pixels' && eyeMode('R') === 'ellipse'" :view="ringR" :color="THEME.R" />
          <DecoderFramePointer @hover="frameHover.R = $event"
            @inspect="(point, event) => inspectDecoder('R', cellAtFrame('R', point), event)" />
        </StreamView>
      </div>
    </div>
    <div class="workspace-controls">
      <section class="pad-group left-pad" aria-label="Left mirror steering">
        <MirrorPad :short="telemetry.short.L">
          <PosPad
            :pos="telemetry.volt.L"
            @select="steerEye('L', $event)"
            :disabled="!!waiting"
            :title="waiting"
            :lim="voltRange"
            :color="THEME.L"
            aria-label="Left mirror position"
            class="position-pad"
          >
            <!-- The scan path asked for in volt space, faint under the flown one
                 where they differ; the crosshair marks its CENTER (spec §views). -->
            <ScanZone v-if="geometry.scan_zone.L" :corners="geometry.scan_zone.L"
              :color="THEME.L" :stroke="voltRange * 0.012" :active="scanning" :faint="!!geometry.scan_flown.L" />
            <Line2D
              v-else
              :data="scanPath.L"
              :color="THEME.L"
              :marker="null"
              :line-width="voltRange * 0.012"
              :style="{ opacity: geometry.scan_flown.L ? 0.35 : scanning ? 1 : 0.7 }"
            />
            <Line2D v-if="geometry.scan_flown.L" :data="geometry.scan_flown.L" :color="THEME.L" :marker="null"
              :line-width="voltRange * 0.012" />
          </PosPad>
        </MirrorPad>
      </section>
      <div class="workspace-actions" data-keep-clear>
        <!-- A plain row, not a <label>, which would
             forward a click on the status text to the button and toggle a
             hardware exposure override. -->
        <div class="scan-row ui-controls native-controls">
          <span class="action-hint" :title="scanHint">
            <UiButton class="scan-button" :variant="stoppable ? 'default' : 'primary'" :pressed="stoppable"
              :disabled="!telemetry.ready || verging || !!outputOff && !stoppable" :pending="scanCall === 'stopScan'" :icon="stoppable ? 'stop' : 'play'"
              :title="scanHint" @click="toggleScan">
              {{ stoppable ? "Stop Scan" : "Start Scan" }}
            </UiButton>
          </span>
          <span class="action-hint" :title="vergenceHint">
            <UiButton class="scan-button" :pressed="engaged"
              :disabled="!telemetry.ready || scanCall !== null || starting" :pending="verging" icon="crosshair"
              :title="vergenceHint" @click="toggleVergence">
              {{ engaged ? "Stop Vergence" : "Auto Vergence" }}
            </UiButton>
            <UiButton ref="vergenceSettingsButton" class="settings-button" icon="sliders"
              title="Auto Vergence settings" aria-label="Auto Vergence settings" :pressed="vergenceOpen" @click="toggleVergenceSettings" />
          </span>
          <div class="scan-status" :class="scanStatus.tone" :title="scanStatus.title">
            <span v-if="failedApart.length" class="failed">
              <span v-for="{ role, title } in failedApart" :key="role" :title="title"><StateGlyph state="fault" :title="title" />{{ role }}</span>
            </span>
            <span v-if="flightShown" class="flight" :class="{ split: flightLines.length > 1 }">
              <template v-for="({ row, short, lost }, i) in flightLines" :key="i">
                <template v-if="lost"><span>{{ lost.role }}</span><span class="lost" :title="lost.title"><StateGlyph state="fault" :title="lost.title" :size="12" />no pictures</span></template>
                <template v-else>
                  <span v-for="(value, cell) in row.slice(0, -1)" :key="cell" :class="{ pattern: cell === row.length - 4, window: cell === row.length - 2 }">{{ value }}</span>
                  <span class="valid" :class="{ short }" :title="short ?? undefined">{{ row[row.length - 1] }}<StateGlyph
                    :class="{ hidden: !short }" state="warning" :size="12" :title="short ?? undefined" /></span>
                </template>
              </template>
            </span>
            <span v-else class="status-text">{{ scanStatus.text }}</span>
            <StateGlyph v-if="scanMarked || !failedApart.length" :class="{ hidden: !scanMarked }" :state="scanGlyph"
              :title="preparing ? 'Planning the mirror path' : scanStatus.title" />
          </div>
          <div class="vergence-status" :class="vergenceStatus.tone" :title="vergenceStatus.title">
            <span class="status-text">{{ vergenceStatus.text }}</span>
            <StateGlyph :class="{ hidden: !isMarked(vergenceStatus.tone) }" :state="vergenceStatus.tone === 'fault' ? 'fault' : 'warning'" :title="vergenceStatus.title" />
            <StateGlyph class="repeating" :class="{ hidden: !repeating }" :state="REPEATING.state" :icon="REPEATING.icon" :title="REPEATING.title" />
          </div>
        </div>
        <div class="display-controls ui-controls native-controls" aria-label="Gain and display controls">
          <div v-for="side in eyes" :key="side" class="display-eye" :aria-label="`${side} gain and display`">
            <h4>{{ side === "L" ? "Left" : "Right" }}</h4>
            <RangeSlider v-for="gain in gainRows(side)" :key="gain.mode" class="gain-slider" v-bind="gain.slider">
              <span>{{ gain.name }}</span>
              <span>{{ gain.readout }}</span>
            </RangeSlider>
            <div class="display-toggles">
              <UiRow inline label="Invert" :title="waiting ?? `${side} invert brightness`">
                <UiToggle :model-value="state.display_profiles[side].output_invert" :label="`${side} invert brightness`" :disabled="!!waiting" :title="waiting ?? `${side} invert brightness`"
                  @update:model-value="patchDisplay(side, { output_invert: $event })" />
              </UiRow>
              <UiRow inline label="Rectify" :title="rectifyTitle(side)">
                <UiToggle :model-value="state.display_profiles[side].rectify" :label="`${side} rectify`" :disabled="!telemetry.ready" :title="rectifyTitle(side)"
                  @update:model-value="patchDisplay(side, { rectify: $event })" />
              </UiRow>
            </div>
          </div>
          <div class="display-divider" :title="waiting">
            <UiLinkToggle class="join-profiles" :model-value="state.display_synced" name="Link gain and display controls"
              :title="waiting ?? (state.display_synced ? 'Unlink gain and display controls' : 'Link gain and display controls using the last edited eye')"
              :disabled="!telemetry.ready" @update:model-value="toggleDisplaySync" />
          </div>
        </div>
        <div class="scan-controls ui-controls native-controls" aria-label="Scan controls">
          <ScanShape v-for="side in eyes" :key="side" class="scan-eye" :eye="side" :state="profiles[side]" :waiting="waiting"
            :refused="geometry.scan_refused[side]"
            :amplitude-default="telemetry.scan_amp_default" :amplitude-max="telemetry.scan_amp_max"
            :zigzag-amplitude-default="state.scan_synced ? telemetry.scan_zigzag_amp_default : telemetry.scan_zigzag_amp_default_eyes[side]" :zigzag-amplitude-max="telemetry.scan_zigzag_amp_max"
            :max-hz="scanControlLimit(side)" :timed="geometry.scan_eyes[side]?.exposure_mode === 'Timed'"
            @patch="patchScanProfile(side, $event)" @reset-amplitude="resetZigzagAmplitude(side, $event)" />
          <div class="display-divider" :title="waiting">
            <UiLinkToggle class="join-profiles" :model-value="state.scan_synced" name="Link scan controls"
              :title="waiting ?? (state.scan_synced ? 'Unlink scan controls' : 'Link scan controls using the last edited eye')"
              :disabled="!telemetry.ready" @update:model-value="toggleScanSync" />
          </div>
        </div>
        <div ref="roomElement" class="room">
          <div v-for="side in scansOnStage ? eyes : []" :key="side" class="room-eye" :aria-label="`${side} scan`">
            <ScanOutcome stacked :state="profiles[side]" :eye="side" :settling="settling(side)" :scope="geometry.scan_scope?.[side]" :flying="geometry.scan_eyes[side]"
              :refused="geometry.scan_refused[side]" :max-hz="scanControlLimit(side)"
              :timed="geometry.scan_eyes[side]?.exposure_mode === 'Timed'" @patch="patchScanProfile(side, $event)" />
            <template v-if="full">
              <DecoderView v-if="decoderKind(side) === 'pixels' && !ringViewed(side)" class="decoder-view" fill
                :key="`${foveaPipe(side)}:${eyeMode(side)}:${frameOf(side)?.shape[1]}x${frameOf(side)?.shape[0]}`"
                :readout="telemetry.ring[side]" :scanning="scanning" :preview-inverted="state.display_profiles[side].output_invert"
                @hover="matrixHover[side] = $event" @inspect="(cell, event) => inspectDecoder(side, cell, event)" />
              <RingHistogram v-else-if="decoderKind(side) === 'pixels'" class="decoder-view" :title="ROLE[side]" :color="THEME[side]" :stage="decoderStage(side)"
                :payload="(side === 'L' ? stripL : stripR).payload.value" :readout="telemetry.ring[side]" :scanning="scanning" />
              <div v-else-if="decoderKind(side) === 'checker'" class="decoder-view checker">
                <div class="psf" :style="{ aspectRatio: CHECKER_PSF_ASPECT }">
                  <DecoderPsfPanel :readout="checkerReadouts[side]" :hovered="hoveredByEye[side].value" :request-id="psfRequestIds[side]" :empty-reason="checkerReason(side)" />
                </div>
              </div>
            </template>
          </div>
        </div>
      </div>
      <section class="pad-group right-pad" aria-label="Right mirror steering">
        <MirrorPad :short="telemetry.short.R">
          <PosPad
            :pos="telemetry.volt.R"
            @select="steerEye('R', $event)"
            :disabled="!!waiting"
            :title="waiting"
            :lim="voltRange"
            :color="THEME.R"
            aria-label="Right mirror position"
            class="position-pad"
          >
            <!-- The scan path asked for in volt space, faint under the flown one
                 where they differ; the crosshair marks its CENTER (spec §views). -->
            <ScanZone v-if="geometry.scan_zone.R" :corners="geometry.scan_zone.R"
              :color="THEME.R" :stroke="voltRange * 0.012" :active="scanning" :faint="!!geometry.scan_flown.R" />
            <Line2D
              v-else
              :data="scanPath.R"
              :color="THEME.R"
              :marker="null"
              :line-width="voltRange * 0.012"
              :style="{ opacity: geometry.scan_flown.R ? 0.35 : scanning ? 1 : 0.7 }"
            />
            <Line2D v-if="geometry.scan_flown.R" :data="geometry.scan_flown.R" :color="THEME.R" :marker="null"
              :line-width="voltRange * 0.012" />
          </PosPad>
        </MirrorPad>
      </section>
    </div>
  </div>
  <Drawer v-model="drawer_height" class="mirror-controls" label="Controls">
    <div class="drawer-fill drawer-page" :class="{ compact: full }">
      <div v-show="vergenceOpen" ref="vergencePage" />
      <div v-show="!vergenceOpen" class="control-grid">
        <UiPanel v-if="!hasZigzag('L')" class="decoder-column" aria-label="L decoder">
          <UiRow inline label="L decoder">
            <UiSegmented allow-empty label="L decoder" :options="decoderOptions"
              :model-value="decoderKind('L')" @update:model-value="setDecoder('L', $event)" />
          </UiRow>
          <template v-if="decoderKind('L') === 'pixels'">
            <UiSegmented v-if="state.scan_profiles.L.scan_mode === 'ellipse'" wide :title="RING_VIEW_TITLE"
              :model-value="decoderViewL" :options="RING_VIEW_OPTIONS" label="L ring view"
              @update:model-value="$event && (decoderViewL = $event)" />
            <div v-else class="signal-row" title="Adaptive combines ridge contrast and area sampling on upright sweeps. Original uses the previous optical fit.">
              <UiSegmented :model-value="state.decoder_eyes.L.algorithm ?? 'adaptive'" :options="algorithmOptions"
                label="L signal decoder" @update:model-value="setAlgorithm('L', $event)" />
              <UiButton icon="grid" aria-label="Left sample grid" title="Left sample grid" :pressed="sampleGridL" @click="sampleGridL = !sampleGridL" />
            </div>
            <RingHistogram v-if="!full && ringViewed('L')" class="decoder-view" :title="ROLE.L" :color="THEME.L" :stage="decoderStage('L')" :payload="stripL.payload.value" :readout="telemetry.ring.L" :scanning="scanning" />
            <DecoderView v-else-if="!full" class="decoder-view" fill
              :key="`${foveaPipe('L')}:${eyeMode('L')}:${frameL?.shape[1]}x${frameL?.shape[0]}`"
              :readout="telemetry.ring.L" :scanning="scanning" :preview-inverted="state.display_profiles.L.output_invert"
              @hover="matrixHover.L = $event"
              @inspect="(cell, event) => inspectDecoder('L', cell, event)" />
          </template>
          <div v-if="decoderKind('L') === 'checker'" class="decoder-view">
            <div class="checker">
              <div v-if="!full" class="psf" :style="{ aspectRatio: CHECKER_PSF_ASPECT }">
                <DecoderPsfPanel :readout="checkerReadouts.L" :hovered="hoveredL" :request-id="psfRequestIds.L"
                  :empty-reason="checkerReason('L')" />
              </div>
              <CheckerCaptureControls eye="L" :waiting="waiting" :max-samples="MAX_CHECKER_SAMPLES"
                :model-value="checkerCounts.L.value" :armed="state.checker_capture.L.armed"
                :progress="telemetry.checker_collecting.L"
                @update:model-value="checkerCounts.L.value = $event"
                @update:armed="patchCheckerCapture('L', { armed: $event })" />
            </div>
          </div>
        </UiPanel>
        <UiPanel class="pattern-section" aria-label="Scan timing">
          <div class="scan-profiles">
            <ScanPatternPane v-for="side in eyes" :key="side" :compact="full" class="scan-profile" :class="{ snake: hasZigzag(side) }"
              :locked="state.snake_lock[side]" :feedback="telemetry.snake_feedback[side]"
              @lock="state.snake_lock = state.scan_synced ? { L: $event, R: $event } : { ...state.snake_lock, [side]: $event }"
              :state="profiles[side]" :eye="side" :settling="settling(side)" :scope="geometry.scan_scope?.[side]" :flying="geometry.scan_eyes[side]"
              :refused="geometry.scan_refused[side]" :max-hz="scanControlLimit(side)"
              :timed="geometry.scan_eyes[side]?.exposure_mode === 'Timed'" @patch="patchScanProfile(side, $event)" />
          </div>
        </UiPanel>
        <UiPanel v-if="!hasZigzag('R')" class="decoder-column" aria-label="R decoder">
          <UiRow inline label="R decoder">
            <UiSegmented allow-empty label="R decoder" :options="decoderOptions"
              :model-value="decoderKind('R')" @update:model-value="setDecoder('R', $event)" />
          </UiRow>
          <template v-if="decoderKind('R') === 'pixels'">
            <UiSegmented v-if="state.scan_profiles.R.scan_mode === 'ellipse'" wide :title="RING_VIEW_TITLE"
              :model-value="decoderViewR" :options="RING_VIEW_OPTIONS" label="R ring view"
              @update:model-value="$event && (decoderViewR = $event)" />
            <div v-else class="signal-row" title="Adaptive combines ridge contrast and area sampling on upright sweeps. Original uses the previous optical fit.">
              <UiSegmented :model-value="state.decoder_eyes.R.algorithm ?? 'adaptive'" :options="algorithmOptions"
                label="R signal decoder" @update:model-value="setAlgorithm('R', $event)" />
              <UiButton icon="grid" aria-label="Right sample grid" title="Right sample grid" :pressed="sampleGridR" @click="sampleGridR = !sampleGridR" />
            </div>
            <RingHistogram v-if="!full && ringViewed('R')" class="decoder-view" :title="ROLE.R" :color="THEME.R" :stage="decoderStage('R')" :payload="stripR.payload.value" :readout="telemetry.ring.R" :scanning="scanning" />
            <DecoderView v-else-if="!full" class="decoder-view" fill
              :key="`${foveaPipe('R')}:${eyeMode('R')}:${frameR?.shape[1]}x${frameR?.shape[0]}`"
              :readout="telemetry.ring.R" :scanning="scanning" :preview-inverted="state.display_profiles.R.output_invert"
              @hover="matrixHover.R = $event"
              @inspect="(cell, event) => inspectDecoder('R', cell, event)" />
          </template>
          <div v-if="decoderKind('R') === 'checker'" class="decoder-view">
            <div class="checker">
              <div v-if="!full" class="psf" :style="{ aspectRatio: CHECKER_PSF_ASPECT }">
                <DecoderPsfPanel :readout="checkerReadouts.R" :hovered="hoveredR" :request-id="psfRequestIds.R"
                  :empty-reason="checkerReason('R')" />
              </div>
              <CheckerCaptureControls eye="R" :waiting="waiting" :max-samples="MAX_CHECKER_SAMPLES"
                :model-value="checkerCounts.R.value" :armed="state.checker_capture.R.armed"
                :progress="telemetry.checker_collecting.R"
                @update:model-value="checkerCounts.R.value = $event"
                @update:armed="patchCheckerCapture('R', { armed: $event })" />
            </div>
          </div>
        </UiPanel>
      </div>
    </div>
  </Drawer>
  <Teleport :to="vergencePage" :disabled="!vergencePage">
    <section v-if="vergenceOpen" ref="vergencePanel" class="vergence-panel ui-controls native-controls" aria-label="Auto Vergence settings"
      :class="{ band: !vergencePage }">
      <UiPanel title="Alignment">
        <div class="dofs" @pointerdown="holdDof">
          <RangeSlider
            v-model="verge" tick-marks="both" aria-label="Verge Distance"
            :title="dofTitle('Convergence depth · far end is ∞')"
            :min="vergeLimit"
            :max="0"
            :neutral="0"
            :step="0.01"
            :color="dofSliderColor"
          >
            <span>Verge Distance</span>
            <span>
              <UiIcon class="loop-drives" :class="{ shown: engaged }" name="crosshair" />
              <span class="dof-value">{{ distance !== Infinity ? `${(distance / 1000).toFixed(4)}m` : "∞" }}</span>
            </span>
          </RangeSlider>
          <RangeSlider
            v-model="shift" tick-marks="both" aria-label="Vertical Shift"
            :title="dofTitle('Raises the left eye, lowers the right')"
            :min="SHIFT_RANGE_DEG.min"
            :max="SHIFT_RANGE_DEG.max"
            :neutral="0"
            :step="0.01"
            :color="dofSliderColor"
          >
            <span>Vertical Shift</span>
            <span>
              <UiIcon class="loop-drives" :class="{ shown: engaged }" name="crosshair" />
              <span class="dof-value">{{ plusSign(shift.toFixed(2)) }}&deg;</span>
            </span>
          </RangeSlider>
        </div>
      </UiPanel>
      <UiPanel title="Auto Vergence">
        <RangeSlider
          v-model="state.auto_vergence_timeout_s" tick-marks="both"
          title="Maximum time for Auto Vergence started by releasing a target drag. Applies to the next release; the current deadline stays fixed. The mirrors hold their final alignment when time expires. The Auto Vergence button runs continuously until stopped."
          aria-label="Auto Vergence Timeout"
          :aria-valuetext="`${state.auto_vergence_timeout_s.toFixed(1)} seconds`"
          :min="AUTO_VERGENCE_TIMEOUT_RANGE.min"
          :max="AUTO_VERGENCE_TIMEOUT_RANGE.max"
          :neutral="DEFAULT_AUTO_VERGENCE_TIMEOUT_S"
          :step="0.1"
        >
          <span>Timeout</span>
          <span>{{ state.auto_vergence_timeout_s.toFixed(1) }} s</span>
        </RangeSlider>
      </UiPanel>
      <UiPanel class="gains" title="Gains" hint="How fast each quantity closes its error">
        <template #head>
          <UiButton class="actions" icon="refresh" aria-label="Reset gains to defaults" title="Reset to defaults" @click="resetGains" />
          <UiButton class="close" variant="quiet" icon="close" title="Close Auto Vergence settings" aria-label="Close Auto Vergence settings" @click="closeVergenceSettings" />
        </template>
        <RangeSlider
          v-for="g in GAINS"
          :key="g.key"
          :model-value="state.tuning[g.key]"
          @update:model-value="setTuning(g.key, $event)"
          tick-marks="major" :aria-label="`${g.label} gain`"
          :title="g.title"
          :min="g.range[0]"
          :max="g.range[1]"
          :neutral="DEFAULT_VERGENCE_TUNING[g.key]"
          :step="g.step"
        >
          <span>{{ g.label }}</span>
          <span>{{ state.tuning[g.key].toFixed(2) }}</span>
        </RangeSlider>
        <RangeSlider
          v-model="minScore" tick-marks="both" aria-label="Min Match Score"
          title="Minimum match confidence the loop will steer on — below it the mirrors hold."
          :min="0"
          :max="1"
          :neutral="DEFAULT_VERGENCE_TUNING.min_score"
          :step="0.01"
        >
          <span>Min Match Score</span>
          <span>{{ minScore.toFixed(2) }}</span>
        </RangeSlider>
      </UiPanel>
    </section>
  </Teleport>
</template>

<style scoped lang="scss">
// Three columns: a picture above, and below it an eye's pad or, in the middle, the actions.
.mirror-workspace {
  // The actions over two status lines; the name of an eye, its two gains and its toggles; the four rows of its scan.
  --controls: calc(3 * var(--h-table-row) + 8 * var(--h-control) + 6 * var(--sp-2) + 2 * var(--sp-4) + var(--sp-8));
  --beside: calc(2 * var(--sp-8) + var(--h-caption) + var(--sp-4));
  --tile: max(var(--w-picture-min), min((100vw - 4 * var(--sp-8)) / 3, (var(--free) - var(--beside) - var(--controls)) * 4 / 3));
  // The scans and decoders under the controls give way with the picture, whose width sets theirs.
  &.full {
    --under: calc(8 * var(--h-table-row) + var(--sp-12) + var(--sp-4));
    --tile: max(var(--w-picture-min), min((100vw - 4 * var(--sp-8)) / 3, (var(--free) - var(--beside) - var(--controls) - var(--under)) / .94));
  }
  // The pads leave two sliders room between them.
  --pad: min(var(--tile), 2 * (var(--tile) - var(--w-slider-min)) - var(--h-control) - 2 * var(--sp-2), max(var(--controls), var(--free) - var(--beside) - var(--tile) * 3 / 4));
  // The actions are wider than a small picture: they reach under its neighbours as far as the pads leave room.
  --wide: max(var(--tile), var(--w-slider) + var(--w-slider-min));
  --gutter: max(var(--sp-8), min((var(--wide) + var(--pad) + 2 * var(--sp-8) - 2 * var(--tile)) / 2, (100vw - 2 * var(--sp-8) - 3 * var(--tile)) / 2));
  flex-direction: column;
  flex-wrap: nowrap;
  align-items: center;
  row-gap: var(--sp-4);
}
.stage-room {
  position: absolute;
  visibility: hidden;
  inline-size: calc((100vw - 4 * var(--sp-8)) / 3);
  block-size: max(0px, var(--page-height) - var(--beside) - (100vw - 4 * var(--sp-8)) / 4 - var(--controls) - var(--sp-12) - var(--sp-4));
}
.cameras, .workspace-controls {
  display: grid;
  grid-template-columns: repeat(3, var(--tile));
  justify-content: center;
  align-items: start;
  column-gap: var(--gutter);
}
.view { min-inline-size: 0; }
.stream { inline-size: 100%; aspect-ratio: 4 / 3; isolation: isolate; }
.pad-group { inline-size: var(--pad); justify-self: center; margin-block-start: calc(-1 * var(--sp-4)); } // the rail is the gap
.workspace-actions {
  display: grid;
  row-gap: var(--sp-4);
  inline-size: min(var(--wide), 2 * (var(--tile) + var(--gutter) - var(--sp-8)) - var(--pad));
  justify-self: center;
}

// What gives way: Fullscreen, which the menu has too, then the read-out, then the name. The menu
// button and Project, the drag handle, always stay.
.stream :deep(> .title) { container: caption / inline-size; }
@container caption (width < 300px) {
  .stream :deep(> .title > .fullscreen) { display: none; }
  .stream :deep(> .title > .title-text) { flex-shrink: 1; }
  .stream :deep(> .title > .title-slot) { flex-shrink: 1000; }
}

// The ring's read-out, in the title row of its fovea.
.ring-status {
  min-inline-size: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-muted);
  font: var(--fs-label)/var(--h-caption) var(--font-mono);
  &.ok { color: var(--text-bright); }
  &.warn { color: var(--warn); }
}

// Each action over its own status, which keeps two lines so that live text moves nothing.
.scan-row, .display-controls, .scan-controls, .room {
  display: grid;
  grid-template-columns: minmax(0, 1fr) var(--h-control) minmax(0, 1fr);
  gap: var(--sp-4) var(--sp-2);
}
.scan-row {
  .action-hint { display: flex; gap: var(--sp-4); min-width: 0; }
  .action-hint:nth-child(2) { grid-column: 3; }
  .scan-button {
    flex: 1 1 0;
    min-width: 0;
    :deep(.button-label) { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
  }
  .scan-status, .vergence-status {
    block-size: calc(2 * var(--h-table-row));
    font-size: var(--fs-label);
    line-height: var(--h-table-row);
    display: flex;
    gap: var(--sp-4);
    // First, where no change of the text moves it.
    > .state-glyph { order: -1; }
    > .repeating { order: 1; margin-inline-start: auto; }
    .hidden { visibility: hidden; }
  }
  // Two lines, then a second column; the failure title belongs to its camera alone.
  .failed {
    flex: none;
    display: grid;
    grid: repeat(2, var(--h-table-row)) / auto-flow max-content;
    column-gap: var(--sp-8);
    margin-inline-end: var(--sp-8);
    color: var(--danger-text);
    > span { display: flex; align-items: center; gap: var(--sp-4); }
  }
  .flight {
    min-width: 0;
    overflow: hidden;
    display: grid;
    --cells: 4;
    grid-template-columns: repeat(var(--cells), max-content);
    align-content: start;
    column-gap: var(--sp-6);
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
    &.split { --cells: 5; }
    .valid { display: inline-flex; align-items: center; gap: var(--sp-4); }
    .short { color: var(--warn); }
    // As wide as the longest name, so that no change of the waveform moves the rate.
    .pattern { min-inline-size: 8ch; }
    .lost { grid-column: 2 / -1; display: flex; align-items: center; gap: var(--sp-4); color: var(--danger-text); }
  }
  // Whole values leave a narrow status, never parts of one; the hover keeps them.
  .scan-status { container: scan-status / inline-size; }
  @container scan-status (max-width: 300px) {
    .flight { --cells: 3; &.split { --cells: 4; } .window { display: none; } }
  }
  @container scan-status (max-width: 209px) {
    .flight { --cells: 2; &.split { --cells: 3; } .pattern { display: none; } }
  }
  // A failed camera's mark takes 3.5em of the same width.
  @container scan-status (max-width: 345px) {
    .failed + .flight { --cells: 4; .window { display: none; } }
  }
  @container scan-status (max-width: 255px) {
    .failed { margin-inline-end: 0; }
    .failed + .flight { --cells: 3; .pattern { display: none; } }
  }
  .status-text {
    min-width: 0;
    height: 100%;
    overflow: hidden;
    white-space: pre-line;
    overflow-wrap: anywhere;
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
  }
  .scan-status { grid-column: 1; grid-row: 2; }
  .vergence-status { grid-column: 3; grid-row: 2; }
}

// ONE status vocabulary across the drawer (scan + vergence): `muted` = nothing
// running, `ok` = healthy, `warn` = the operator must look, `fault` = halted or refused, `dim`
// rides `ok` for a deliberate, expected pause.
.scan-status,
.vergence-status {
  font-family: var(--font-mono);
  min-width: 0;
  color: var(--text-muted);
  &.ok {
    color: var(--text-bright);
  }
  &.dim {
    opacity: 0.65;
  }
  &.warn {
    color: var(--warn);
  }
  &.fault {
    color: var(--danger-text);
  }
}

.loop-drives {
  visibility: hidden;
  vertical-align: middle;
  &.shown { visibility: visible; }
}
.dof-value { display: inline-block; min-inline-size: 11ch; text-align: end; font-variant-numeric: tabular-nums; }

// Gains and display of the eyes, side by side, and the button that links them on the line between.
.display-eye { --w-label: var(--w-choice); display: grid; align-content: start; row-gap: var(--sp-2); min-inline-size: 0; }
h4 { margin: 0; color: var(--text-muted); font: var(--fs-label)/var(--h-table-row) var(--font-mono); }
.display-toggles { display: flex; justify-content: space-between; gap: var(--sp-2); > * { flex: none; } }
.scan-controls { margin-block-start: var(--sp-4); }
:is(.display-eye, .scan-eye, .room-eye):first-child { grid-column: 1; }
:is(.display-eye, .scan-eye, .room-eye):nth-child(2) { grid-column: 3; }
.display-divider { grid-column: 2; grid-row: 1; position: relative; display: grid; place-items: center; }
.display-divider::before { content: ""; position: absolute; inset-block: 0; border-inline-start: 1px dashed var(--border); }
.join-profiles { z-index: 1; }

// What is left under the controls down to the handle of the drawer. It never makes the page higher.
.room {
  block-size: max(0px, var(--free) - var(--beside) - var(--tile) * .75 - var(--controls) - var(--sp-12) - var(--sp-4));
  margin-block-start: calc(-1 * var(--sp-4));
  overflow: clip;
}
.room-eye { margin-block-start: var(--sp-8); display: flex; flex-direction: column; gap: var(--sp-4); min-block-size: 0; }

// The drawer: a decoder an eye, and the scans between them. One height whatever the waveform, the
// decoder and the page: what its fullest part needs, and more of a window that has it to spare.
.drawer-page {
  block-size: calc(clamp(5 * var(--h-control) + var(--sp-12), 41vh - 8 * var(--h-control), 9 * var(--h-control)) + 2 * var(--sp-8));
  > * { block-size: 100%; }
  // Without the scans and decoders, which are on the stage.
  &.compact { block-size: calc(3 * var(--h-control) + var(--sp-2) + 2 * var(--sp-8)); }
}
.control-grid { display: flex; > * + * { border-inline-start: 1px solid var(--border); } }
.decoder-column { flex: 0 0 224px; }
.signal-row { display: flex; justify-content: space-between; }
.decoder-view { flex: 1; min-block-size: 0; }
.checker {
  display: flex;
  gap: var(--sp-8);
  block-size: 100%;
  .psf { flex: none; block-size: 100%; max-inline-size: calc(100% - 14ch); }
  > :last-child { flex: 1; align-content: start; }
  @media (min-height: 900px) {
    flex-direction: column;
    gap: var(--sp-4);
    .psf { flex: 1; block-size: auto; min-block-size: 0; max-inline-size: 100%; align-self: center; }
    > :last-child { flex: none; }
  }
}
.pattern-section { flex: 1 1 0; }
.scan-profiles { flex: 1; display: flex; min-block-size: 0; gap: var(--sp-8); }
.scan-profile {
  flex: 1 1 auto;
  & + & { border-inline-start: 1px dashed var(--border); padding-inline-start: var(--sp-8); }
}

.gains .close { margin-inline-start: auto; }
.dofs { display: grid; gap: var(--sp-2); }
// The other page of the drawer; while that is closed a band, which the page gives its height.
.vergence-panel {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) minmax(0, 2fr);
  &.band {
    position: fixed;
    inset: auto 0 0;
    border-block-start: 1px solid var(--border);
    --surface: var(--bg-chrome);
    background: var(--surface);
    // Under it, the handle of a closed drawer.
    &::after { content: ""; grid-column: 1 / -1; block-size: var(--h-caption); }
  }
  > * + * { border-inline-start: 1px solid var(--border); }
  > .gains {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, var(--w-slider)));
    column-gap: var(--sp-8);
    align-content: start;
    > :first-child { grid-column: 1 / -1; }
  }
  // All seven sliders in one row; the depth and its read-out need more than the others.
  @media (min-width: 1280px) {
    grid-template-columns: minmax(0, 2.5fr) minmax(0, 1.05fr) minmax(0, 4.1fr);
    .dofs { grid-template-columns: repeat(2, minmax(0, 1fr)); column-gap: var(--sp-8); }
    > .gains { grid-template-columns: repeat(4, minmax(0, var(--w-slider))); }
  }
}
</style>
