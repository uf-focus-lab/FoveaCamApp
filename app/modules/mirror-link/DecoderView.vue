<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed, nextTick, ref, useTemplateRef, watch } from "vue";
import UiButton from "@src/ui/UiButton.vue";
import type { RingReadout } from "@lib/ring-code";
import type { DecoderCellId } from "@lib/decoder-inspection";
import DecoderEmptyState from "./DecoderEmptyState.vue";
import { decoderCellAt } from "./decoder-hover";
import { decoderEmptyCaption } from "./decoder-status";
import { decoderClick } from "./decoder-click";

const props = defineProps<{
  readout: RingReadout | null | undefined;
  scanning: boolean;
  frozen?: boolean;
  previewInverted: boolean;
  sampleGridLabel?: string;
  selectedCell?: DecoderCellId | null;
  hoveredCell?: DecoderCellId | null;
}>();
const showSampleGrid = defineModel<boolean>("showSampleGrid", { default: false });
const emit = defineEmits<{ hover: [cell: DecoderCellId | null]; inspect: [cell: DecoderCellId | null, event: MouseEvent] }>();
const hovered = ref<DecoderCellId | null>(null);
const click = decoderClick();
let pointer: { clientX: number; clientY: number } | null = null;
function clearHover(): void {
  if (!hovered.value) return;
  hovered.value = null;
  emit("hover", null);
}
function leaveMatrix(): void { pointer = null; clearHover(); }
function cellUnderPointer(event: { clientX: number; clientY: number }): DecoderCellId | null {
  const bounds = canvas.value?.getBoundingClientRect();
  if (!bounds || !props.scanning || !bounds.width || !bounds.height) return null;
  return decoderCellAt(rows.value, columns.value, event.clientX - bounds.left, event.clientY - bounds.top, bounds.width, bounds.height);
}
function hoverCell(event: { clientX: number; clientY: number }): void {
  pointer = { clientX: event.clientX, clientY: event.clientY };
  const cell = cellUnderPointer(event);
  if (!cell) return clearHover();
  const { row, column } = cell;
  if (hovered.value?.row === row && hovered.value.column === column) return;
  hovered.value = { row, column }; emit("hover", hovered.value);
}
const cellStyle = (cell: DecoderCellId) => ({
  left: `${cell.column / columns.value * 100}%`, top: `${cell.row / rows.value.length * 100}%`,
  width: `${100 / columns.value}%`, height: `${100 / rows.value.length}%`,
});
const grid = computed(() => props.readout?.grid);
watch([grid, () => props.scanning], () => {
  if (!props.scanning) leaveMatrix();
  const nextGrid = grid.value;
  void nextTick(() => { if (pointer && props.scanning && grid.value === nextGrid) hoverCell(pointer); });
}, { flush: "sync" });
const canvas = useTemplateRef<HTMLCanvasElement>("canvas");
const rows = computed(() => props.scanning ? (grid.value?.rows ?? []) : []);
const columns = computed(() => Math.max(0, ...rows.value.map(row => row.confidences.length)));
const hasGrid = computed(() => rows.value.length > 0 && columns.value > 0);
const hoverMarker = computed(() => {
  const hover = props.hoveredCell === undefined ? hovered.value : props.hoveredCell;
  return hover && (hover.row !== props.selectedCell?.row || hover.column !== props.selectedCell.column) ? hover : null;
});
const gridAspect = computed(() => hasGrid.value ? columns.value / rows.value.length : 1);
const caption = computed(() => decoderEmptyCaption(props.scanning, props.readout, props.frozen));
const matrixTitle = computed(() => {
  const readout = grid.value;
  if (!hasGrid.value || !readout) return undefined;
  const minPitch = Math.min(...rows.value.map(row => row.minChipPx).filter(value => Number.isFinite(value) && value > 0));
  return [
    readout.geometry?.kind === "annular" ? "Visible annular cells" : "Camera-oriented cells",
    readout.status !== "resolved" && (readout.reason || "Grid uncertain"),
    rows.value.some(row => row.clipped) && "Clipped at camera bounds",
    rows.value.some(row => row.unknownEnds) && "Dark endpoints unknown",
    Number.isFinite(readout.quality) && `Signal quality ${readout.quality.toFixed(2)}`,
    Number.isFinite(minPitch) && `Min chip ${minPitch.toFixed(1)} px`,
    props.previewInverted && "Preview brightness inverted",
  ].filter(Boolean).join(" · ");
});
function draw(): void {
  const el = canvas.value;
  if (!el) return;
  // One equally sized slot per reconstructed chip, regardless of its source
  // pitch. Rows can have different lengths; the unused tail stays empty.
  const cell = 12;
  el.width = Math.max(1, columns.value * cell);
  el.height = Math.max(1, rows.value.length * cell);
  const ctx = el.getContext("2d");
  if (!ctx) return;
  ctx.clearRect(0, 0, el.width, el.height);
  rows.value.forEach((row, y) => row.confidences.forEach((value, x) => {
    if(row.valid?.[x]===false){
      ctx.fillStyle="#c8cdd3";ctx.fillRect(x*cell,y*cell,cell,cell);
      ctx.strokeStyle="#8793a0";ctx.beginPath();ctx.moveTo(x*cell,y*cell);ctx.lineTo((x+1)*cell,(y+1)*cell);ctx.stroke();
      return;
    }
    if (!Number.isFinite(value)) return;
    const gray = Math.round(Math.max(0, Math.min(1, value)) * 255);
    ctx.fillStyle = `rgb(${gray},${gray},${gray})`;
    ctx.fillRect(x * cell, y * cell, cell, cell);
    ctx.strokeStyle = "rgba(128,128,128,0.35)";
    ctx.strokeRect(x * cell + 0.5, y * cell + 0.5, cell - 1, cell - 1);
  }));
}
// Worker output is already paced. Draw in the same update as the readout so
// snapshot exports cannot race a separate delayed canvas render.
watch([grid, () => props.scanning, canvas], draw, { immediate: true, flush: "sync" });
</script>

<template>
  <div class="decoder">
    <div class="matrix" :title="matrixTitle"
      @pointerdown="click.down" @pointermove="click.move" @pointerup="click.end"
      @pointerleave="click.cancel" @pointercancel="click.cancel"
      @click="event => { if (click.accept(event)) emit('inspect', cellUnderPointer(event), event); }">
      <div v-show="hasGrid" class="matrix-canvas" :style="{ '--grid-aspect': gridAspect }">
        <canvas ref="canvas" aria-label="Chip whiteness grid. Black is zero, white is one, and hatched cells are excluded." @pointermove="hoverCell" @pointerleave="leaveMatrix" />
        <span v-if="hoverMarker" class="cell-marker hover-cell" :class="{ preview: selectedCell !== undefined }"
          :style="cellStyle(hoverMarker)" aria-hidden="true" />
        <span v-if="selectedCell && hasGrid" class="cell-marker selected-cell" :style="cellStyle(selectedCell)" aria-hidden="true" />
      </div>
      <DecoderEmptyState v-if="!hasGrid" :reason="caption" />
    </div>
    <div class="legend">
      <span title="Hatched cells are excluded" :style="{ visibility: hasGrid ? 'visible' : 'hidden' }"><i class="black" /> 0 black <i class="white" /> 1 white</span>
      <UiButton v-if="sampleGridLabel" class="sample-grid-button" icon="grid" :aria-label="sampleGridLabel"
        :title="sampleGridLabel" :pressed="showSampleGrid" @click="showSampleGrid = !showSampleGrid" />
    </div>
  </div>
</template>

<style scoped lang="scss">
.decoder { width: 100%; min-width: 0; }
.matrix {
  box-sizing: border-box; width: 100%; aspect-ratio: 16 / 9; container-type: size;
  display: grid; place-items: center; overflow: hidden;
  background: var(--bg-canvas); border: 1px solid var(--border);
  cursor: zoom-in;
}
.matrix-canvas {
  position: relative;
  width: min(100cqw, calc(100cqh * var(--grid-aspect)));
  height: min(100cqh, calc(100cqw / var(--grid-aspect)));
}
.cell-marker { position: absolute; pointer-events: none; box-shadow: inset 0 0 0 2px #ffce4b; background: #ffce4b40; }
.preview { box-shadow: inset 0 0 0 1px #7bc5f2; background: #7bc5f230; }
canvas { display: block; width: 100%; height: 100%; margin: 0; image-rendering: pixelated; }
.legend {
  display: flex; align-items: center; justify-content: space-between; gap: var(--sp-4); min-height: var(--h-control);
  color: var(--text-muted); font-size: var(--fs-label);
}
.legend i { display: inline-block; width: 8px; height: 8px; border: 1px solid #888; vertical-align: baseline; }
.black { background: #000; }
.white { background: #fff; margin-left: var(--sp-4); }
.sample-grid-button { margin-left: auto; }
</style>
