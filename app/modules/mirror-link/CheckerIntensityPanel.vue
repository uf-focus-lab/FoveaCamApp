<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script lang="ts">
const side = 144, depth = 62, span = side + depth;
const labelLeft = 34, labelTop = 6;
const width = labelLeft + span + 8;
const height = labelTop + span + 19;
export const CHECKER_PSF_ASPECT = width / height;
</script>

<script setup lang="ts">
import { computed, useTemplateRef, watch } from "vue";
import { psfCenterline, type PsfEnvelope, type PsfTile } from "@lib/decoder-psf";
import { checkerOffsetTicks, checkerPsfBand, checkerPsfTrace, checkerPsfViewport } from "./checker-profile-plot";
import DecoderEmptyState from "./DecoderEmptyState.vue";

const props = defineProps<{
  tile?: PsfTile;
  envelope?: PsfEnvelope;
  label?: string;
  emptyHeading?: string;
  emptyReason?: string;
  title?: string;
}>();
const image = useTemplateRef<HTMLCanvasElement>("tile");
const measurementLabel = computed(() => {
  if (!props.tile) return "PSF";
  if (props.label) return `PSF · ${props.label}`;
  const count = props.envelope?.count;
  return count ? `PSF · Mean · ${count} ${count === 1 ? "spot" : "spots"}` : "PSF";
});
const measurementTitle = computed(() => [measurementLabel.value, props.title].filter(Boolean).join("\n"));

watch([image, () => props.tile], ([canvas, tile]) => {
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  if (!tile) return;
  const pixels = ctx.createImageData(tile.x.samples, tile.y.samples);
  tile.pixels.forEach((value, i) => {
    if (!Number.isFinite(value)) return;
    const dst = i * 4;
    pixels.data[dst] = pixels.data[dst + 1] = pixels.data[dst + 2] = value;
    pixels.data[dst + 3] = 255;
  });
  ctx.putImageData(pixels, 0, 0);
}, { flush: "post" });

type Box = { x: number; y: number; width: number; height: number };
type Point = [number, number];
const layout = computed(() => {
  const left = props.tile ? labelLeft : (width - span) / 2;
  const top = props.tile ? labelTop : (height - span) / 2;
  return {
    tileBox: { x: left, y: top + depth, width: side, height: side },
    xBox: { x: left, y: top, width: side, height: depth },
    yBox: { x: left + side, y: top + depth, width: depth, height: side },
    cornerBox: { x: left + side, y: top, width: depth, height: depth },
  };
});
const tileBox = computed(() => layout.value.tileBox);
const cornerBox = computed(() => layout.value.cornerBox);
const offsetLabelRight = computed(() => tileBox.value.x - 13);
const offsetLabelRow = computed(() => tileBox.value.y + side + 12);
const intensityFullScale = 255;
const intensityTicks = [0.25, 0.5, 0.75];
const viewport = computed(() => {
  const { x, y } = tileBox.value;
  return checkerPsfViewport({ x, y, size: side }, props.tile);
});
const offsetTicks = computed(() => checkerOffsetTicks(-viewport.value.halfSpan, viewport.value.halfSpan, side, 28));

function placement(box: Box) {
  return { left: `${100 * box.x / width}%`, top: `${100 * box.y / height}%`,
    width: `${100 * box.width / width}%`, height: `${100 * box.height / height}%` };
}

function segment(from: Point, to: Point) {
  return `M${from.join(",")}L${to.join(",")}`;
}

function intensityPosition(fraction: number): Point {
  const amount = depth * fraction;
  return [cornerBox.value.x + amount, cornerBox.value.y + depth - amount];
}

const intensityGrid = computed(() => intensityTicks.map(fraction => {
  const [x, y] = intensityPosition(fraction);
  return `M${cornerBox.value.x},${y}H${x}V${layout.value.yBox.y}`;
}).join(" "));
const intensityRuler = computed(() => segment(intensityPosition(0), intensityPosition(1)));

function plot(axis: "X" | "Y") {
  const vertical = axis === "Y";
  const box = vertical ? layout.value.yBox : layout.value.xBox;
  const { atX, atY } = viewport.value;
  const { tile, envelope } = props;
  const radius = (vertical ? tile?.y.radius : tile?.x.radius) ?? 0;
  const values = tile ? psfCenterline(tile, axis) : [];
  const low = vertical ? envelope?.yMin : envelope?.xMin;
  const high = vertical ? envelope?.yMax : envelope?.xMax;
  function at(offset: number, fraction: number): Point {
    const [x, y] = intensityPosition(fraction);
    return vertical ? [x, atY(offset)] : [atX(offset), y];
  }
  const point = (index: number, value: number) => at(index - radius, value / intensityFullScale);
  const offsetLine = (offset: number) => segment(at(offset, 0), at(offset, 1));
  function intensityLine(fraction: number) {
    const [x, y] = intensityPosition(fraction);
    return vertical ? segment([x, box.y], [x, box.y + box.height])
      : segment([box.x, y], [box.x + box.width, y]);
  }
  const { major, minor } = offsetTicks.value;
  const offsetGrid = [...major, ...minor].filter(value => value !== 0);
  const { trace, isolated } = checkerPsfTrace(values, point);
  const { band, whiskers } = low && high && (envelope?.count ?? 0) > 1
    ? checkerPsfBand(low, high, point) : { band: "", whiskers: "" };
  return {
    axis, box, trace, isolated, band, whiskers,
    grid: [...offsetGrid.map(offsetLine), ...intensityTicks.map(intensityLine)].join(" "),
    zero: offsetLine(0),
  };
}

const plots = computed(() => [plot("X"), plot("Y")]);
const tileAxes = computed(() => {
  const { x: left, y: tileTop } = tileBox.value;
  const bottom = tileTop + side;
  const { atX, atY } = viewport.value;
  const { major, minor } = offsetTicks.value;
  const tickPath = (vertical: boolean, length: number, offsets: number[]) => offsets.map(offset => {
    const x = atX(offset), y = atY(offset);
    return vertical ? segment([left, y], [left - length, y]) : segment([x, bottom], [x, bottom + length]);
  });
  return {
    x: [...tickPath(false, 4, major), ...tickPath(false, 2, minor)].join(" "),
    y: [...tickPath(true, 4, major), ...tickPath(true, 2, minor)].join(" "),
    labels: major.map(offset => ({ offset, x: atX(offset), y: atY(offset),
      text: offset < 0 ? `−${-offset}` : offset > 0 ? `+${offset}` : "0" })),
  };
});
const guide = computed(() => {
  const { atX, atY, raster: { x, y, width, height } } = viewport.value;
  return {
    x: segment([atX(0), y], [atX(0), y + height]),
    y: segment([x, atY(0)], [x + width, atY(0)]),
  };
});
</script>

<template>
  <div class="intensity-panel" role="group" :aria-label="measurementLabel" :aria-description="title">
    <div class="measurement" :title="measurementTitle">
      <div class="tile" :class="{ sampled: tile }" :style="placement(tileBox)" />
      <canvas v-show="tile" ref="tile" class="tile-raster"
        :width="tile?.x.samples ?? 1" :height="tile?.y.samples ?? 1"
        :style="placement(viewport.raster)" role="img"
        aria-label="Aligned PSF at 1 camera px per sample" />
      <svg :viewBox="`0 0 ${width} ${height}`" class="measurement-axes">
        <rect v-bind="tileBox" class="frame tile-frame" />
        <g v-if="tile" aria-hidden="true">
          <path :d="guide.x" class="guide guide-x" />
          <path :d="guide.y" class="guide guide-y" />
        </g>
        <g v-for="p in plots" :key="p.axis" class="chart" :class="p.axis.toLowerCase()" role="img"
          :aria-label="`${p.axis} centerline intensity as a percentage of full scale by camera pixel offset${p.band || p.whiskers ? ', with minimum to maximum range' : ''}`">
          <rect v-bind="p.box" class="surface" />
          <path :d="p.grid" class="grid" />
          <path :d="p.zero" class="zero" />
          <rect v-bind="p.box" class="frame" />
          <path :d="p.band" class="envelope" />
          <path v-if="p.whiskers" :d="p.whiskers" class="envelope-whiskers" />
          <path :d="p.trace" class="trace" />
          <circle v-for="(point, i) in p.isolated" :key="i" :cx="point[0]" :cy="point[1]" r="1.8" class="trace-point" />
        </g>
        <g class="intensity-axes" role="img" aria-label="Shared intensity scale from 0% to 100% of full scale">
          <rect v-bind="cornerBox" class="surface" />
          <path :d="intensityGrid" class="grid" />
          <path :d="intensityRuler" class="frame intensity-ruler" />
          <rect v-bind="cornerBox" class="frame" />
          <text :x="cornerBox.x + 4" :y="cornerBox.y + depth - 22" dominant-baseline="middle">0%</text>
          <text :x="cornerBox.x + depth / 2 - 5" :y="cornerBox.y + depth / 2 - 4" text-anchor="end" dominant-baseline="middle">50%</text>
          <text :x="cornerBox.x + depth - 15" :y="cornerBox.y + 7" text-anchor="end" dominant-baseline="middle">100%</text>
        </g>
        <g v-if="tile" class="offset-axis x" text-anchor="middle" dominant-baseline="middle">
          <path :d="tileAxes.x" class="frame" />
          <text v-for="mark in tileAxes.labels" :key="mark.offset" :x="mark.x" :y="offsetLabelRow"
            :class="{ 'zero-label': mark.offset === 0 }">{{ mark.text }}</text>
        </g>
        <g v-if="tile" class="offset-axis y" text-anchor="end" dominant-baseline="middle">
          <path :d="tileAxes.y" class="frame" />
          <text v-for="mark in tileAxes.labels" :key="mark.offset" :x="offsetLabelRight" :y="mark.y"
            :class="{ 'zero-label': mark.offset === 0 }">{{ mark.text }}</text>
        </g>
        <text v-if="tile" class="offset-unit" :x="offsetLabelRight" :y="offsetLabelRow"
          text-anchor="end" dominant-baseline="middle" aria-hidden="true">px</text>
      </svg>
      <DecoderEmptyState v-if="!tile" class="empty-tile" :style="placement(tileBox)"
        :heading="emptyHeading" :reason="emptyReason" :role="emptyReason ? 'status' : undefined" />
    </div>
  </div>
</template>

<style scoped>
.intensity-panel { width: 100%; max-width: 420px; min-width: 0; }
.measurement {
  position: relative;
  --x-trace: #6bbdf7;
  --y-trace: #efb763;
}
.tile, .tile-raster, .empty-tile { position: absolute; }
.empty-tile { pointer-events: none; }
.tile { background: var(--bg-canvas); }
.tile-raster { display: block; image-rendering: pixelated; }
.tile.sampled {
  background: repeating-linear-gradient(135deg, var(--bg-canvas) 0 3px, var(--border) 3px 4px);
}
.measurement-axes { position: relative; display: block; width: 100%; height: auto; overflow: visible; }
.chart.x { --trace: var(--x-trace); }
.chart.y { --trace: var(--y-trace); }
text { fill: var(--text-muted); font: var(--fs-xs) var(--font-mono); }
.zero-label { fill: var(--text-strong); }
.surface { fill: var(--bg-canvas); }
.frame, .grid, .zero, .trace, .guide { fill: none; }
.frame, .grid { shape-rendering: crispEdges; }
.frame { stroke: var(--border-muted); }
.intensity-ruler { shape-rendering: auto; }
.grid { stroke: var(--border); opacity: .7; }
.zero { stroke: var(--trace); stroke-dasharray: 2 3; opacity: .5; }
.guide { stroke-width: .65; stroke-dasharray: 2 3; opacity: .45; }
.guide-x { stroke: var(--x-trace); }
.guide-y { stroke: var(--y-trace); }
.envelope { fill: var(--trace); opacity: .22; }
.envelope-whiskers { fill: none; stroke: var(--trace); opacity: .55; }
.trace { stroke: var(--trace); stroke-width: 1.35; stroke-linecap: round; stroke-linejoin: round; }
.trace-point { fill: var(--trace); }
</style>
