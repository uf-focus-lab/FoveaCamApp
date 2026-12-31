<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import ElementSize from '@lib/element-size';
import { computed, getCurrentInstance, onUnmounted, ref, shallowRef } from 'vue';
import type { ScanProfile, ScanScopeTelemetry } from './contract';
import { frameLatest, useLocalEcho } from '@src/composables/liveInput';
import type { WindowMarker } from './scan';
import { eyeScanPlan, nominalScan, scanScope } from './scan-program';
import { movedMarkers, repeatScopeWindows, scopeDragPatch, scopeMarkers, snapshotScopeProfile, type ScopeEdge, type ScopePatch } from './scope-interaction';
const props = defineProps<{ state: ScanProfile; scope?: ScanScopeTelemetry | null; timed?: boolean; eye?: string; readonly?: boolean; fixedWindow?: boolean }>();
const emit = defineEmits<{ patch: [ScopePatch] }>();
const svg = shallowRef<SVGSVGElement | null>(null);
const drawn = new ElementSize(svg);
/** Drawing units of the plot with its ticks, and of the five digits left of it. The labels stay 10 px
 *  high at any width, so in a narrow drawing they take more of its units. */
const LABEL_PX = 10, PLOT = 331, DIGITS_PX = 5 * .6 * LABEL_PX;
const viewWidth = computed(() => Math.max(360, PLOT / (1 - DIGITS_PX / Math.max(drawn.width || 360, 2 * DIGITS_PX))));
const labelSize = computed(() => LABEL_PX * viewWidth.value / (drawn.width || 360));
const clipId = `scope-plot-${getCurrentInstance()!.uid}`;
const dragging = ref(false);
const activeHandle = ref<string | null>(null);
const handleKey = (index: number, cycle: number, edge: ScopeEdge) => `${index}:${cycle}:${edge}`;
const asked = computed<{ scope: ScanScopeTelemetry | null; error: string | null }>(() => {
  try { return { scope: scanScope(nominalScan(eyeScanPlan(props.state)), false), error: null }; } catch (e) { return { scope: null, error: e instanceof Error ? e.message : null }; }
});
const shown = computed(() => props.scope ?? asked.value.scope);
const shapeError = computed(() => props.scope ? null : asked.value.error);
const peak = (scope: ScanScopeTelemetry | null, axis: 'x' | 'y') => Math.max(0, ...(scope?.points ?? []).map(p => Math.abs(p[axis])));
const askedPeaks = computed(() => (['x', 'y'] as const).map(axis => ({ axis, peak: peak(asked.value.scope, axis) })));
const period = computed(() => shown.value?.periodUs ?? 1);
const x = (t: number) => 34 + (t / period.value + .5) * 154;
/** The window under the pointer, until the published scope has followed the last edit. */
const requested = useLocalEcho<WindowMarker[]>(
  () => props.readonly ? shown.value?.markers ?? [] : scopeMarkers(shown.value, props.timed),
  () => {}, { settleMs: 400, held: () => dragging.value });
const sweepUs = computed(() => shown.value?.sweeps[0]?.lengthUs ?? period.value);
const windows = computed(() => repeatScopeWindows(requested.value, period.value));
const applied = computed(() => repeatScopeWindows((shown.value?.sweeps ?? []).map(s => ({ tOffsetUs: s.startUs, pulseUs: s.lengthUs })), period.value));
const available = computed(() => !!shown.value?.points.length);
const extent = computed(() => Math.max(.01, peak(shown.value, 'x'), peak(shown.value, 'y'), ...askedPeaks.value.map(a => a.peak)) * 1.12);
const y = (v: number) => 66 - v / extent.value * 46;
const trace = (axis: 'x' | 'y') => {
  const points = shown.value?.points ?? [];
  if (!points.length) return '';
  const data = [-1, 0, 1, 2].flatMap(cycle => points.map(p => ({ t: p.tOffsetUs + cycle * period.value, v: p[axis] })));
  return data.map((p, i) => `${i ? 'L' : 'M'}${x(p.t).toFixed(2)} ${y(p.v).toFixed(2)}`).join(' ');
};
const ticks = [-.5, 0, .5, 1, 1.5];
/** Below this width the numbers of the half periods run into their neighbours. */
const HALVES_PX = 200;
const numbered = (tick: number) => Number.isInteger(tick) || (drawn.width || 360) >= HALVES_PX;
const reshape = frameLatest((patch: ScopePatch) => emit('patch', patch));
let held: { pointer: number; startX: number; width: number; period: number; sweep: number; profile: ScanProfile; markers: WindowMarker[]; index: number; edge: ScopeEdge } | null = null;
function start(e: PointerEvent, index: number, edge: ScopeEdge, cycle: number) {
  if (props.readonly || e.button !== 0 || held || !svg.value) return;
  e.preventDefault(); e.stopPropagation();
  held = { pointer: e.pointerId, startX: e.clientX, width: svg.value.getBoundingClientRect().width, period: period.value, sweep: sweepUs.value, profile: snapshotScopeProfile(props.state), markers: requested.value, index, edge };
  dragging.value = true;
  activeHandle.value = edge === 'body' ? null : handleKey(index, cycle, edge);
  svg.value.setPointerCapture(e.pointerId);
}
function move(e: PointerEvent) {
  if (!held || e.pointerId !== held.pointer || !held.width) return;
  const patch = scopeDragPatch(held.profile, held.index, held.edge, (e.clientX - held.startX) / held.width * viewWidth.value / 308 * 2 * held.period, held.sweep);
  requested.value = movedMarkers(held.markers, held.profile, patch, held.sweep);
  reshape.push(patch);
}
function stop(e?: PointerEvent) {
  if (e && held?.pointer !== e.pointerId) return;
  reshape.flush();
  const id = held?.pointer; held = null; dragging.value = false; activeHandle.value = null;
  if (id !== undefined && svg.value?.hasPointerCapture(id)) svg.value.releasePointerCapture(id);
}
function keyboard(e: KeyboardEvent, index: number, edge: ScopeEdge) {
  if (props.readonly || !['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
  e.preventDefault();
  const patch = scopeDragPatch(props.state, index, edge, (e.key === 'ArrowLeft' ? -1 : 1) * period.value * (e.shiftKey ? .01 : .001), sweepUs.value);
  requested.value = movedMarkers(requested.value, props.state, patch, sweepUs.value);
  emit('patch', patch);
}
const windowLabel = (index: number) => `Exposure at ${((requested.value[index]?.tOffsetUs ?? 0) / 1000).toFixed(2)} ms`;
const edgeLabel = (edge: 'start' | 'end', timeUs: number) => `Exposure ${edge}, ${(timeUs / 1000).toFixed(3)} ms`;
onUnmounted(() => stop());
</script>
<template>
  <div class="scope" :class="{ dragging, readonly }">
    <svg ref="svg" :viewBox="`${360 - viewWidth} 0 ${viewWidth} 137`" :style="{ '--label-size': `${labelSize}px` }" :role="readonly || fixedWindow ? 'img' : undefined" :aria-label="`${eye ? `${eye} · ` : ''}Mirror angle offset and exposure timing`" @pointermove="move" @pointerup="stop" @pointercancel="stop" @lostpointercapture="stop">
      <defs><clipPath :id="clipId"><rect x="34" y="10" width="308" height="108" /></clipPath></defs>
      <path d="M37 5h8" class="trace trace-x" /><text x="48" y="8">X°</text>
      <g :transform="`translate(${10 + 1.4 * labelSize} 0)`"><path d="M37 5h8" class="trace trace-y" /><text x="48" y="8">Y°</text></g>
      <text x="342" y="8" text-anchor="end">T {{ (period / 1000).toFixed(2) }} ms</text>
      <rect x="34" y="10" width="308" height="108" class="plot" />
      <g v-for="tick in ticks" :key="tick"><path :d="`M${x(tick * period)} 10v108`" class="grid" /><text v-if="numbered(tick)" :x="x(tick * period)" y="133" text-anchor="middle">{{ tick === 0 ? '0' : `${tick}T` }}</text></g>
      <path d="M34 66h308" class="zero" />
      <text v-if="available" x="29" y="22" text-anchor="end">+{{ extent.toPrecision(2) }}</text><text x="29" y="69" text-anchor="end">0</text><text v-if="available" x="29" y="115" text-anchor="end">−{{ extent.toPrecision(2) }}</text>
      <g :clip-path="`url(#${clipId})`">
        <rect v-for="(w, i) in applied" :key="`applied${i}`" :x="x(w.start)" y="10" :width="Math.max(0, x(w.end)-x(w.start))" height="108" class="applied" :class="{ adjacent: w.cycle !== 0 }" />
        <template v-for="a in askedPeaks" :key="a.axis">
          <path v-if="available && a.peak > .02 * extent" :d="`M34 ${y(a.peak)}h308M34 ${y(-a.peak)}h308`" class="asked" :class="`trace-${a.axis}`" />
        </template>
        <path v-if="available" :d="trace('x')" class="trace trace-x" /><path v-if="available" :d="trace('y')" class="trace trace-y" />
        <template v-if="fixedWindow">
          <rect v-for="(w, i) in windows" :key="`requested${i}`" :x="x(w.start)" y="12"
            :width="Math.max(1, x(w.end) - x(w.start))" height="104" class="fixed-window"
            :class="{ adjacent: w.cycle !== 0 }"><title>Frame exposure</title></rect>
        </template>
        <template v-else-if="!readonly">
          <g v-for="(w, i) in windows" :key="i" :class="{ adjacent: w.cycle !== 0 }">
            <rect :x="x(w.start)" y="12" :width="Math.max(1,x(w.end)-x(w.start))" height="104" class="window" tabindex="0" role="button" :aria-label="windowLabel(w.index)" @pointerdown="start($event,w.index,'body',w.cycle)" @keydown="keyboard($event,w.index,'body')"><title>{{ windowLabel(w.index) }}</title></rect>
            <template v-for="edge in (['start','end'] as const)" :key="edge">
              <g v-if="w[edge] >= -.5 * period && w[edge] <= 1.5 * period" class="handle" :class="{ active: activeHandle === handleKey(w.index,w.cycle,edge) }" tabindex="0" role="button" :aria-label="edgeLabel(edge, w[edge])" @pointerdown="start($event,w.index,edge,w.cycle)" @keydown="keyboard($event,w.index,edge)">
                <title>{{ edgeLabel(edge, w[edge]) }}</title>
                <path :d="`M${x(w[edge])} 12v104`" class="handle-hit" />
                <path :d="`M${x(w[edge])} 12v104`" class="handle-mark" />
              </g>
            </template>
          </g>
        </template>
      </g>
      <text v-if="!available" x="188" y="56" text-anchor="middle" class="unavailable">—<title>{{ shapeError ?? 'No drawable shape' }}</title></text>
    </svg>
  </div>
</template>
<style scoped>
.scope { min-width:0; font-variant-numeric:tabular-nums; }
svg { display:block; width:100%; touch-action:none; overflow:visible; user-select:none; }
.readonly svg { touch-action: pan-y; }
.readonly .applied:not(.adjacent) { opacity: .2; }
text { fill:var(--text-muted,#91a0af); font-size:var(--label-size); font-family:var(--font-mono,monospace); pointer-events:none; }.plot { fill:var(--bg-canvas,#111820); stroke:var(--border,#36414b); }.grid { stroke:var(--border,#36414b); stroke-width:.5; }.zero { stroke:var(--text-muted,#81909d); stroke-dasharray:3 3; opacity:.7; }
.applied { fill:#ffce00; opacity:.10; pointer-events:none; }.applied.adjacent { fill:#8793a0; opacity:.06; }.trace { fill:none; stroke-width:1.5; pointer-events:none; }.asked { fill:none; stroke-width:.8; stroke-dasharray:4 4; opacity:.5; pointer-events:none; }.trace-x { stroke:#68b8f7; }.trace-y { stroke:#efb763; }
.fixed-window { fill:#ffce00; fill-opacity:.08; stroke:#ffce00; stroke-opacity:.4; stroke-width:.6; }
.fixed-window.adjacent { fill:#8793a0; stroke:#8793a0; }
.window { fill:#ffce00; fill-opacity:.04; stroke:transparent; stroke-width:.6; cursor:grab; }.adjacent .window { fill:#8793a0; }.dragging .window { cursor:grabbing; }
.handle { cursor:ew-resize; }.handle:focus-visible { outline:2px solid var(--accent-bright); outline-offset:-1px; }.handle-hit { fill:none; stroke:transparent; stroke-width:10; pointer-events:stroke; }.handle-mark { fill:none; stroke:#ffce00; stroke-width:1.5; opacity:0; pointer-events:none; }.adjacent .handle-mark { stroke:#8793a0; }.handle:hover .handle-mark,.handle:focus-visible .handle-mark,.handle.active .handle-mark { opacity:1; }.window:focus-visible { outline:2px solid var(--accent-bright); }.unavailable { fill:var(--danger-text); pointer-events:auto; }
</style>
