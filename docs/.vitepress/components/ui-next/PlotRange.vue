<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue';
import { useChart, type ChartDomain } from './chart';
import { arrowDelta, clamp, round } from '../../../../app/src/ui/precision';

export type PlotRangeHandle = 'start' | 'body' | 'end';
const props = withDefaults(defineProps<{
  label: string;
  bounds?: ChartDomain;
  handles?: readonly PlotRangeHandle[];
  minDuration?: number;
  step?: number;
  fineStep?: number;
  digits?: number;
  unit?: string;
  active?: boolean;
  disabled?: boolean;
}>(), { handles: () => ['start', 'body', 'end'], minDuration: 0, step: .1, fineStep: .01, digits: 2 });
const model = defineModel<ChartDomain>({ required: true });
const emit = defineEmits<{ activate: [] }>();
const chart = useChart();
const drag = ref<{ id: number; handle: PlotRangeHandle; at: number; initial: ChartDomain; target: SVGRectElement }>();

const limits = computed(() => {
  const axis = chart.xDomain();
  const lower = Math.min(...axis);
  const upper = Math.max(...axis);
  const [a, b] = props.bounds ?? axis;
  return [clamp(Math.min(a, b), lower, upper), clamp(Math.max(a, b), lower, upper)] as const;
});
const region = computed(() => {
  const plot = chart.plot();
  const start = chart.mapX(model.value[0]);
  const end = chart.mapX(model.value[1]);
  const left = clamp(Math.min(start, end), plot.left, plot.right);
  const right = clamp(Math.max(start, end), plot.left, plot.right);
  const [first, last] = chart.xDomain();
  return { left, right, y: plot.top + 2, width: right - left, height: Math.max(0, plot.height - 4), reversed: first > last };
});

function handleLimits(handle: PlotRangeHandle, [start, end]: ChartDomain = model.value): ChartDomain {
  const [low, high] = limits.value;
  if (handle === 'start') return [low, Math.max(low, Math.min(high, end - props.minDuration))];
  if (handle === 'end') return [Math.min(high, Math.max(low, start + props.minDuration)), high];
  return [low, Math.max(low, high - (end - start))];
}

function update(handle: PlotRangeHandle, value: number, initial: ChartDomain = model.value) {
  const [min, max] = handleLimits(handle, initial);
  const next = clamp(round(value, props.digits), min, max);
  const [start, end] = initial;
  if (handle === 'start') model.value = [next, end];
  else if (handle === 'end') model.value = [start, next];
  else model.value = [next, clamp(round(next + (end - start), props.digits), next, limits.value[1])];
}

function start(event: PointerEvent, handle: PlotRangeHandle) {
  if (props.disabled || event.button !== 0 || drag.value) return;
  const at = chart.pointerX(event);
  if (at === undefined) return;
  const target = event.currentTarget as SVGRectElement;
  event.preventDefault();
  emit('activate');
  target.focus({ preventScroll: true });
  if (event.isTrusted) target.setPointerCapture(event.pointerId);
  drag.value = { id: event.pointerId, handle, at, initial: model.value, target };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', stop);
  window.addEventListener('pointercancel', stop);
  window.addEventListener('blur', finish);
}

function move(event: PointerEvent) {
  const current = drag.value;
  if (!current || current.id !== event.pointerId || props.disabled) return;
  if (event.pointerType === 'mouse' && !(event.buttons & 1)) {
    finish();
    return;
  }
  const at = chart.pointerX(event);
  if (at === undefined) return;
  const initial = current.initial[current.handle === 'end' ? 1 : 0];
  update(current.handle, initial + at - current.at, current.initial);
}

function stop(event: PointerEvent) {
  if (drag.value?.id === event.pointerId) finish();
}

function finish() {
  if (!drag.value) return;
  const { id, target } = drag.value;
  drag.value = undefined;
  if (target.hasPointerCapture(id)) target.releasePointerCapture(id);
  window.removeEventListener('pointermove', move);
  window.removeEventListener('pointerup', stop);
  window.removeEventListener('pointercancel', stop);
  window.removeEventListener('blur', finish);
}
onBeforeUnmount(finish);

function keydown(event: KeyboardEvent, handle: PlotRangeHandle) {
  if (props.disabled) return;
  const [min, max] = handleLimits(handle);
  const initial = model.value[handle === 'end' ? 1 : 0];
  const delta = arrowDelta(event, props.step, props.fineStep);
  const next = event.key === 'Home' ? min : event.key === 'End' ? max : delta === undefined ? undefined : initial + delta;
  if (next === undefined) return;
  event.preventDefault();
  emit('activate');
  update(handle, next);
}

function atLeft(handle: PlotRangeHandle) {
  return (handle === 'start') !== region.value.reversed;
}

function handleRect(handle: PlotRangeHandle) {
  const plot = chart.plot();
  const width = region.value.width >= 1 ? region.value.width : Math.min(24, plot.width);
  const left = clamp(region.value.left - (width - region.value.width) / 2, plot.left, plot.right - width);
  const right = left + width;
  const edge = Math.min(12, width * .3);
  if (handle === 'body') {
    const start = props.handles.includes('start') ? edge : 0;
    const end = props.handles.includes('end') ? edge : 0;
    return { x: left + (region.value.reversed ? end : start), width: width - start - end };
  }
  return { x: atLeft(handle) ? left : right - edge, width: edge };
}

function gripPath(handle: PlotRangeHandle) {
  const box = handleRect(handle);
  const x = box.x + box.width / 2;
  const center = region.value.y + region.value.height / 2;
  if (handle === 'body') return [-4, 0, 4].map(offset => `M${x + offset} ${center - 4}v8`).join(' ');
  return `M${x} ${center - 7}v14`;
}

function valueText(handle: PlotRangeHandle) {
  const value = model.value[handle === 'end' ? 1 : 0].toFixed(props.digits);
  return props.unit ? `${value} ${props.unit}` : value;
}
</script>

<template>
  <g class="ui-plot-range" :class="{ 'is-active': active, 'is-dragging': drag, 'is-disabled': disabled }">
    <g :clip-path="chart.clipPath" class="range-paint" aria-hidden="true">
      <rect class="range-fill" :x="region.left" :y="region.y" :width="region.width" :height="region.height" />
      <path class="range-edges" :d="`M${region.left} ${region.y}v${region.height} M${region.right} ${region.y}v${region.height}`" />
    </g>
    <g v-for="handle in handles" :key="handle" class="range-control" :class="[handle, { 'is-grabbed': drag?.handle === handle }]">
      <rect class="range-target" v-bind="handleRect(handle)" :y="region.y" :height="region.height"
        :tabindex="disabled ? undefined : 0" role="slider" :aria-disabled="disabled || undefined"
        :aria-label="`${label} ${handle === 'body' ? 'position' : handle}`"
        :aria-valuemin="handleLimits(handle)[0]" :aria-valuemax="handleLimits(handle)[1]"
        :aria-valuenow="model[handle === 'end' ? 1 : 0]" :aria-valuetext="valueText(handle)"
        @focus="emit('activate')" @pointerdown="start($event, handle)" @keydown="keydown($event, handle)" />
      <path class="range-grip" :d="gripPath(handle)" aria-hidden="true" />
    </g>
  </g>
</template>

<style scoped>
.ui-plot-range { color: var(--ui-muted); }
.ui-plot-range.is-active { color: var(--ui-accent); }
.ui-plot-range.is-disabled { opacity: .5; }
.range-paint, .range-grip { pointer-events: none; }
.range-fill { fill: currentColor; opacity: .1; }
.is-active .range-fill { opacity: .16; }
.range-edges { fill: none; stroke: currentColor; opacity: .5; }
.is-active .range-edges { opacity: 1; }
.range-target { fill: transparent; stroke: transparent; touch-action: none; outline: none; }
.range-target:focus-visible { stroke: var(--ui-focus); stroke-width: 2px; }
.range-control { cursor: ew-resize; }
.range-control.body { cursor: grab; }
.is-dragging .body { cursor: grabbing; }
.is-disabled .range-control { cursor: default; }
.range-grip { fill: none; stroke: currentColor; stroke-width: 2px; stroke-linecap: round; opacity: 0; }
.ui-plot-range:not(.is-disabled) .range-control:is(:hover, .is-grabbed) .range-grip,
.range-target:focus-visible + .range-grip { opacity: 1; }
</style>
