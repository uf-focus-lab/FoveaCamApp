<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed, inject, onMounted, onUnmounted, ref, shallowRef, useTemplateRef, watch } from "vue";
import { ROLE, THEME } from "@lib/camera-config";
import type { CheckerPoint, CheckerReadout } from "@lib/checker-decoder";
import type { DecoderCell, DecoderCellId, DecoderInspection } from "@lib/decoder-inspection";
import { pointInDecoderCell, prepareDecoderPsf, samePsfSelection } from "@lib/decoder-psf";
import type { RingReadout } from "@lib/ring-code";
import { useSession } from "@lib/orchestrator/client";
import FrameView from "@src/components/FrameView.vue";
import { debugWindowChrome } from "@src/ui/window-chrome";
import CheckerIntensityPanel, { CHECKER_PSF_ASPECT } from "./CheckerIntensityPanel.vue";
import DecoderFramePointer from "./DecoderFramePointer.vue";
import DecoderView from "./DecoderView.vue";
import { checkerFailureCaption } from "./decoder-status";
import ScanScope from "./ScanScope.vue";
import { mirrorLink } from "./contract";
import { normalizeScanPhase, SCAN_HZ_DIGITS } from "./scan";
import { scanFrequency } from "./scan-controls";

const props = defineProps<{ eye: "L" | "R" }>();
const session = useSession(mirrorLink, "mirror-link", { passive: true });
const chrome = inject(debugWindowChrome, undefined);
const inspection = shallowRef<DecoderInspection | null>(null);
const selected = ref<DecoderCellId | null>(null);
const hovered = ref<DecoderCellId | null>(null);
const content = useTemplateRef<HTMLElement>("content");
const visuals = useTemplateRef<HTMLDivElement>("visuals");
const status = ref("Click a MirrorLink camera frame to inspect it.");
const saveStatus = ref("");
const saving = ref(false);
const frameTitle = computed(() => `${ROLE[props.eye]} - Frozen`);

watch(() => session.telemetry.decoder_inspection[props.eye], (id, _, onCleanup) => {
  inspection.value = null;
  selected.value = null;
  hovered.value = null;
  saveStatus.value = "";
  if (id == null) {
    status.value = "Click a MirrorLink camera frame to inspect it.";
    return;
  }
  let current = true;
  onCleanup(() => { current = false; });
  status.value = "Loading frozen frame…";
  void session.call("getDecoderInspection", { side: props.eye, id }).then(sample => {
    if (!current) return;
    inspection.value = sample;
    selected.value = sample?.selectedCell ?? null;
    if (!sample) status.value = "Frame unavailable. Click a MirrorLink camera frame again.";
  }).catch(() => {
    if (current) status.value = "Could not load the frozen frame.";
  });
}, { immediate: true });

const frameImage = computed(() => {
  if (!inspection.value) return null;
  const { pixels, channels, source: { width, height } } = inspection.value;
  if (channels === 4) {
    const rgba = new Uint8ClampedArray(pixels.buffer, pixels.byteOffset, pixels.byteLength);
    return new ImageData(rgba as Uint8ClampedArray<ArrayBuffer>, width, height);
  }
  const image = new ImageData(width, height);
  for (let src = 0, dst = 0; dst < image.data.length; src += channels, dst += 4) {
    const red = pixels[src];
    image.data[dst] = red;
    image.data[dst + 1] = channels === 1 ? red : pixels[src + 1];
    image.data[dst + 2] = channels === 1 ? red : pixels[src + 2];
    image.data[dst + 3] = 255;
  }
  return image;
});

function findCell(id: DecoderCellId | null) {
  return id ? inspection.value?.cells.find(cell => cell.row === id.row && cell.column === id.column) : undefined;
}
const cell = computed(() => findCell(selected.value));
const pixelReadout = computed(() => inspection.value?.kind === "pixels"
  ? inspection.value.decoderReadout as RingReadout | undefined : undefined);
const checkerReadout = computed(() => inspection.value?.kind === "checker"
  ? inspection.value.decoderReadout as CheckerReadout | undefined : undefined);
const checkerImage = computed(() => {
  const sample = inspection.value;
  if (sample?.kind !== "checker" || checkerReadout.value?.ok === false) return undefined;
  const { source: { width, height }, pixels, channels } = sample;
  return { data: pixels, width, height, channels };
});
const measurePsf = computed(() => {
  const image = checkerImage.value;
  // Checker snapshots keep the decoder's detected spots and their complete footprints.
  if (image && inspection.value) return prepareDecoderPsf(image, inspection.value.cells);
});
const meanPsf = computed(() => measurePsf.value?.(null));
const psf = computed(() => cell.value ? measurePsf.value?.(cell.value) : meanPsf.value);
const checkerEmpty = computed(() => {
  const readout = checkerReadout.value;
  if (readout?.ok === false) return { reason: checkerFailureCaption(readout.reason) };
  if (!inspection.value?.cells.length) return { reason: "No Checker result" };
  return { heading: "PSF unavailable", reason: cell.value ? undefined : "No fully visible spots" };
});
const frozenTileTitle = computed(() => {
  const source = inspection.value?.source;
  const sequence = source?.seqExact ?? source?.seq;
  return sequence == null ? "Frozen frame" : `Frozen frame ${sequence}`;
});
const outline = (cell?: DecoderCell) => cell?.polygon.map(point => `${point.x},${point.y}`).join(" ");
const cellOutline = computed(() => outline(cell.value));
const hoverOutline = computed(() => {
  const preview = findCell(hovered.value);
  return preview !== cell.value ? outline(preview) : undefined;
});
const cellLabel = computed(() => cell.value ? `Cell ${cell.value.row}, ${cell.value.column}` : undefined);

function toggleSelection(id: DecoderCellId | null) {
  selected.value = findCell(id) && !samePsfSelection(selected.value, id) ? id : null;
}

function frameCellAt(point: CheckerPoint | null): DecoderCellId | null {
  const sample = inspection.value;
  if (!sample || !point) return null;
  const offset = sample.kind === "checker" ? 0.5 : 0;
  const position = { x: point.x - offset, y: point.y - offset };
  const picked = sample.cells.find(c => pointInDecoderCell(position, c.polygon));
  return picked ? { row: picked.row, column: picked.column } : null;
}

const scanSummary = computed(() => {
  const profile = inspection.value?.scan?.state;
  if (!profile) return "";
  const pattern = profile.scan_fourier ? "Fourier" : { ellipse: "Ring", triangle: "Scan", sawtooth: "Sawtooth", zigzag: "Snake" }[profile.scan_mode];
  if (pattern === "Snake") return `Snake · ${(profile.zigzag_period_us / 1000).toFixed(1)} ms · ${profile.zigzag_rows} rows`;
  const frequency = scanFrequency(profile).toFixed(SCAN_HZ_DIGITS);
  const phase = Math.round(normalizeScanPhase(profile.scan_phase) * 180 / Math.PI) % 360;
  return `${pattern} · ${frequency} Hz · Phase ${phase}°`;
});

const frameAspect = computed(() => {
  const source = inspection.value?.source;
  return source ? source.width / source.height : 1;
});
const chartAspect = computed(() => inspection.value?.kind === "checker" ? CHECKER_PSF_ASPECT : 4 / 3);
const gridStyle = computed(() => ({
  "--frame-aspect": frameAspect.value,
  gridTemplateColumns: `minmax(0, ${frameAspect.value}fr) minmax(0, ${chartAspect.value}fr)`,
}));

watch([inspection, content, visuals], ([sample, body, row], _, onCleanup) => {
  if (!chrome || !sample || !body || !row) return;
  const preferredWidth = Math.ceil(44 + 340 * (frameAspect.value + chartAspect.value));
  const observer = new ResizeObserver(() => {
    const bounds = body.getBoundingClientRect();
    if (!bounds.width) return;
    chrome.fitInspector({
      snapshotId: sample.id,
      preferredWidth,
      viewportWidth: window.innerWidth,
      height: Math.ceil(bounds.height),
      minimumHeight: Math.ceil(row.getBoundingClientRect().bottom - bounds.top + 12),
    });
  });
  observer.observe(body);
  onCleanup(() => observer.disconnect());
}, { flush: "post" });

async function saveFrozenFrame() {
  const sample = inspection.value;
  if (!sample || saving.value) return;
  const id = sample.id;
  const selectedCell = selected.value && { ...selected.value };
  const sequence = sample.source.seqExact ?? sample.source.seq ?? id;
  saving.value = true;
  saveStatus.value = "";
  try {
    const path = await window.foveaBridge.showExportSaveDialog(`MirrorLink-${props.eye}-${sequence}`, "png");
    if (!path) return;
    await session.call("saveDecoderInspection", { side: props.eye, id, path, selectedCell });
    if (inspection.value?.id === id) saveStatus.value = "Saved PNG and metadata";
  } catch (error) {
    if (inspection.value?.id === id) saveStatus.value = error instanceof Error ? error.message : String(error);
  } finally {
    saving.value = false;
  }
}

function onSaveKey(event: KeyboardEvent) {
  if (event.key.toLowerCase() !== "s" || (!event.metaKey && !event.ctrlKey) || event.altKey || event.shiftKey) return;
  event.preventDefault();
  if (!event.repeat) void saveFrozenFrame();
}
onMounted(() => window.addEventListener("keydown", onSaveKey));
const unregisterSave = chrome?.registerSave({
  run: () => void saveFrozenFrame(),
  disabled: computed(() => !inspection.value || saving.value),
  title: computed(() => inspection.value
    ? `${props.eye === "L" ? "Left" : "Right"} ${inspection.value.kind === "checker" ? "Checker" : "Pixels"} Inspector`
    : ""),
});
onUnmounted(() => {
  unregisterSave?.();
  window.removeEventListener("keydown", onSaveKey);
});
</script>

<template>
  <main v-if="inspection" ref="content" class="decoder-inspection">
    <div ref="visuals" class="inspection-grid" :style="gridStyle">
      <div class="frozen-frame">
        <FrameView :title="frameTitle" :theme="THEME[eye]" :frame-image="frameImage"
          width="100%" height="100%" style="margin-top: 0" :invert="inspection.previewInverted" :overlay="false" :fullscreen="false">
          <g :transform="inspection.kind === 'checker' ? 'translate(.5 .5)' : undefined">
            <polygon v-if="hoverOutline" class="preview-outline" :points="hoverOutline" />
            <polygon v-if="cellOutline" class="cell-outline" :points="cellOutline" />
          </g>
          <DecoderFramePointer @hover="point => hovered = frameCellAt(point)" @inspect="point => toggleSelection(frameCellAt(point))" />
        </FrameView>
      </div>
      <div v-if="inspection.kind === 'pixels'" class="matrix-column">
        <div class="chart-title">
          <strong>Confidence Matrix</strong>
          <span v-if="cellLabel">{{ cellLabel }}</span>
        </div>
        <DecoderView :scanning="true" frozen :readout="pixelReadout" :preview-inverted="inspection.previewInverted"
          :selected-cell="selected" :hovered-cell="hovered" @hover="cell => hovered = findCell(cell) ? cell : null"
          @inspect="toggleSelection" />
      </div>
      <CheckerIntensityPanel v-else class="frozen-psf" :tile="psf?.tile" :envelope="psf?.envelope" :label="cellLabel" :title="frozenTileTitle"
        :empty-heading="checkerEmpty.heading" :empty-reason="checkerEmpty.reason" />
    </div>
    <section v-if="inspection.scan" class="frozen-scan" aria-label="Frozen scan controls">
      <header>
        <h2>Scan Controls</h2>
        <span>{{ scanSummary }}</span>
      </header>
      <ScanScope :state="inspection.scan.state" :scope="inspection.scan.scope" :timed="inspection.scan.timed"
        :eye="eye" readonly />
    </section>
    <p v-if="saveStatus" class="save-status" role="status">{{ saveStatus }}</p>
  </main>
  <p v-else class="inspection-status" role="status">{{ status }}</p>
</template>

<style scoped lang="scss">
.decoder-inspection {
  box-sizing: border-box;
  padding: 8px 16px 16px;
}
.inspection-grid {
  display: grid;
  gap: 12px;
  align-items: start;
  padding-top: 30px;
}
.frozen-frame {
  aspect-ratio: var(--frame-aspect);
  min-width: 0;
  :deep(.inspect-target) { cursor: crosshair; }
}
.cell-outline { fill: #ffcf4b26; stroke: #ffcf4b; stroke-width: 2; vector-effect: non-scaling-stroke; }
.preview-outline { fill: #7bc5f21c; stroke: #7bc5f2; stroke-width: 1; vector-effect: non-scaling-stroke; }
.matrix-column, .decoder-inspection .frozen-psf {
  position: relative;
  min-width: 0;
  max-width: none;
}
.chart-title {
  position: absolute;
  bottom: 100%;
  display: flex;
  align-items: baseline;
  gap: .65em;
  max-width: 100%;
  margin-bottom: 5px;
  color: var(--text-muted);
  font-size: .78em;
  strong { color: var(--text-strong); }
}
.frozen-scan {
  width: min(100%, 540px);
  margin: 16px auto 0;
  header {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    flex-wrap: wrap;
    gap: 3px 12px;
    margin-bottom: 6px;
    color: var(--text-muted);
    font-size: .76em;
  }
  h2 { margin: 0; color: var(--text-strong); font-size: 1.08em; font-weight: 600; }
}
.inspection-status { margin: 0; padding: 32px 16px; color: var(--text-muted); text-align: center; }
.save-status {
  position: fixed;
  z-index: 1;
  right: 16px;
  bottom: 12px;
  margin: 0;
  max-width: calc(100% - 32px);
  padding: 6px 10px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--bg-chrome);
  color: var(--text);
  font-size: .78em;
}
</style>
