<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed, getCurrentInstance, onUnmounted, ref } from 'vue';
import type { ScanProfile, ScanScopeTelemetry } from './contract';
import { delayedProfileMarkers, scanDefinition } from './scan-definition';
import { repeatScopeWindows, scopeDragPatch, scopeMarkerName, scopeMarkers, scopeTimingDiffers, snapshotScopeProfile, type ScopeEdge, type ScopePatch } from './scope-interaction';
const props = defineProps<{ state: ScanProfile; scope?: ScanScopeTelemetry | null; timed?: boolean; eye?: string; readonly?: boolean; fixedWindow?: boolean; calibratedControlDelayUs?: number }>();
const emit = defineEmits<{ patch: [ScopePatch] }>();
const svg = ref<SVGSVGElement>();
const clipId = `scope-plot-${getCurrentInstance()!.uid}`;
const dragging = ref(false);
const activeHandle = ref<string | null>(null);
const handleKey = (index: number, cycle: number, edge: ScopeEdge) => `${index}:${cycle}:${edge}`;
const resetDurationUs = computed(() => props.scope?.compilation?.resetDurationUs ?? 1);
const requestedPeriod = computed(() => scanDefinition(props.state, resetDurationUs.value).periodUs);
const period = computed(() => props.scope?.periodUs ?? requestedPeriod.value);
const x = (t: number) => 34 + (t / period.value + .5) * 154;
const requested = computed(() => scopeMarkers(props.state, props.timed, resetDurationUs.value));
const windows = computed(() => repeatScopeWindows(requested.value, requestedPeriod.value, [-.5 * period.value, 1.5 * period.value]));
const committed = computed(() => repeatScopeWindows(props.scope?.markers ?? [], period.value));
const timingPending = computed(() => {
  if (!props.scope) return false;
  const state = props.state;
  const adjusted = !state.scan_fourier && (state.scan_mode === 'sawtooth' || state.scan_mode === 'zigzag')
    ? delayedProfileMarkers({
        ...snapshotScopeProfile(state),
        snake_control_delay_us: state.snake_control_delay_us ?? props.calibratedControlDelayUs ?? 0,
        saw_control_delay_us: state.saw_control_delay_us ?? props.calibratedControlDelayUs ?? 0,
      }, requested.value)
    : requested.value;
  return scopeTimingDiffers(requestedPeriod.value, adjusted, props.scope.periodUs, props.scope.markers);
});
const available = computed(() => props.scope?.calibrated && props.scope.points.length > 0);
const extent = computed(() => Math.max(.01, ...((props.scope?.points ?? []).flatMap(p => [Math.abs(p.x), Math.abs(p.y)]))) * 1.12);
const y = (v: number) => 66 - v / extent.value * 46;
const trace = (axis: 'x' | 'y') => {
  const points = props.scope?.points ?? [];
  if (!available.value || !points.length) return '';
  const data = [-1, 0, 1, 2].flatMap(cycle => points.map(p => ({ t: p.tOffsetUs + cycle * period.value, v: p[axis] })));
  return data.map((p, i) => `${i ? 'L' : 'M'}${x(p.t).toFixed(2)} ${y(p.v).toFixed(2)}`).join(' ');
};
const ticks = [-.5, 0, .5, 1, 1.5];
let held: { pointer: number; startX: number; width: number; period: number; profile: ScanProfile; index: number; edge: ScopeEdge } | null = null;
function start(e: PointerEvent, index: number, edge: ScopeEdge, cycle: number) {
  if (props.readonly || e.button !== 0 || held || !svg.value) return;
  e.preventDefault(); e.stopPropagation();
  held = { pointer: e.pointerId, startX: e.clientX, width: svg.value.getBoundingClientRect().width, period: period.value, profile: snapshotScopeProfile(props.state), index, edge };
  dragging.value = true;
  activeHandle.value = edge === 'body' ? null : handleKey(index, cycle, edge);
  svg.value.setPointerCapture(e.pointerId);
}
function move(e: PointerEvent) {
  if (!held || e.pointerId !== held.pointer || !held.width) return;
  emit('patch', scopeDragPatch(held.profile, held.index, held.edge, (e.clientX - held.startX) / held.width * 360 / 308 * 2 * held.period, props.timed, resetDurationUs.value));
}
function stop(e?: PointerEvent) {
  if (e && held?.pointer !== e.pointerId) return;
  const id = held?.pointer; held = null; dragging.value = false; activeHandle.value = null;
  if (id !== undefined && svg.value?.hasPointerCapture(id)) svg.value.releasePointerCapture(id);
}
function keyboard(e: KeyboardEvent, index: number, edge: ScopeEdge) {
  if (props.readonly || !['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
  e.preventDefault();
  emit('patch', scopeDragPatch(props.state, index, edge, (e.key === 'ArrowLeft' ? -1 : 1) * period.value * (e.shiftKey ? .01 : .001), props.timed, resetDurationUs.value));
}
function locked(index: number, edge: ScopeEdge) { return props.timed && !props.state.scan_fourier && props.state.scan_mode === 'triangle' && index > 0 && edge === 'end'; }
const message = computed(() => props.scope?.error ?? 'Calibrate mirror steering to preview voltage');
const markerLabels = computed(() => requested.value.map(marker => {
  const profile = props.state;
  const sweep = scopeMarkerName(marker);
  const legOffset = profile.scan_mode === 'triangle' && !profile.scan_fourier
    ? profile.tri_exposure_delay_us?.[sweep === 'Return' && !profile.tri_window_sync ? 1 : 0] ?? 0
    : 0;
  const offsetUs = !profile.scan_fourier && profile.scan_mode === 'sawtooth'
    ? marker.tOffsetUs : profile.scan_exposure_delay_us + legOffset;
  const delay = (offsetUs / 1000).toFixed(2);
  return { sweep, offset: `${sweep} exposure offset: ${delay} ms` };
}));
function edgeLabel(index: number, edge: 'start' | 'end', timeUs: number) {
  const sweep = markerLabels.value[index]!.sweep.toLowerCase();
  return `Requested ${sweep} exposure ${edge}, ${(timeUs / 1000).toFixed(3)} ms`;
}
onUnmounted(() => stop());
</script>
<template>
  <div class="scope" :class="{ dragging, readonly }">
    <svg ref="svg" viewBox="0 0 360 137" :role="readonly || fixedWindow ? 'img' : undefined" :aria-label="`${eye ? `${eye} · ` : ''}Mirror voltage relative to neutral and exposure timing`" @pointermove="move" @pointerup="stop" @pointercancel="stop" @lostpointercapture="stop">
      <defs><clipPath :id="clipId"><rect x="34" y="10" width="308" height="108" /></clipPath></defs>
      <text x="29" y="8" text-anchor="end">V</text>
      <path d="M37 5h8" class="trace trace-x" /><text x="48" y="8">X</text>
      <path d="M60 5h8" class="trace trace-y" /><text x="71" y="8">Y</text>
      <text v-if="!readonly && timingPending" x="188" y="8" text-anchor="middle" class="pending">Timing pending</text>
      <text x="342" y="8" text-anchor="end">T {{ (period / 1000).toFixed(2) }} ms</text>
      <rect x="34" y="10" width="308" height="108" class="plot" />
      <g v-for="tick in ticks" :key="tick"><path :d="`M${x(tick * period)} 10v108`" class="grid" /><text :x="x(tick * period)" y="133" text-anchor="middle">{{ tick === 0 ? '0' : `${tick}T` }}</text></g>
      <path d="M34 66h308" class="zero" />
      <text v-if="available" x="29" y="22" text-anchor="end">+{{ extent.toPrecision(2) }}</text><text x="29" y="69" text-anchor="end">0</text><text v-if="available" x="29" y="115" text-anchor="end">−{{ extent.toPrecision(2) }}</text>
      <g :clip-path="`url(#${clipId})`">
        <rect v-for="(w, i) in committed" :key="`applied${i}`" :x="x(w.start)" y="10" :width="Math.max(0, x(w.end)-x(w.start))" height="108" class="applied" :class="{ adjacent: w.cycle !== 0 }" />
        <path v-if="available" :d="trace('x')" class="trace trace-x" /><path v-if="available" :d="trace('y')" class="trace trace-y" />
        <template v-if="fixedWindow">
          <rect v-for="(w, i) in windows" :key="`requested${i}`" :x="x(w.start)" y="12"
            :width="Math.max(1, x(w.end) - x(w.start))" height="104" class="fixed-window"
            :class="{ adjacent: w.cycle !== 0 }"><title>Requested frame exposure</title></rect>
        </template>
        <template v-else-if="!readonly">
          <g v-for="(w, i) in windows" :key="i" :class="{ adjacent: w.cycle !== 0 }">
            <rect :x="x(w.start)" y="12" :width="Math.max(1,x(w.end)-x(w.start))" height="104" class="window" tabindex="0" role="button" :aria-label="markerLabels[w.index]?.offset" @pointerdown="start($event,w.index,'body',w.cycle)" @keydown="keyboard($event,w.index,'body')"><title>{{ markerLabels[w.index]?.offset }}</title></rect>
            <template v-for="edge in (['start','end'] as const)" :key="edge">
              <g v-if="!locked(w.index,edge) && w[edge] >= -.5 * period && w[edge] <= 1.5 * period" class="handle" :class="{ active: activeHandle === handleKey(w.index,w.cycle,edge) }" tabindex="0" role="button" :aria-label="edgeLabel(w.index, edge, w[edge])" @pointerdown="start($event,w.index,edge,w.cycle)" @keydown="keyboard($event,w.index,edge)">
                <title>{{ edgeLabel(w.index, edge, w[edge]) }}</title>
                <path :d="`M${x(w[edge])} 12v104`" class="handle-hit" />
                <path :d="`M${x(w[edge])} 12v104`" class="handle-mark" />
              </g>
            </template>
          </g>
        </template>
      </g>
      <text v-if="!available" x="188" y="56" text-anchor="middle" class="unavailable">{{ message.length > 48 ? message.slice(0,47)+'…' : message }}<title>{{ message }}</title></text>
    </svg>
  </div>
</template>
<style scoped>
.scope { min-width:0; font-variant-numeric:tabular-nums; }
svg { display:block; width:100%; touch-action:none; overflow:visible; user-select:none; }
.readonly svg { touch-action: pan-y; }
.readonly .applied:not(.adjacent) { opacity: .2; }
text { fill:var(--text-muted,#91a0af); font-size:8px; font-family:var(--font-mono,monospace); pointer-events:none; }.plot { fill:var(--bg-canvas,#111820); stroke:var(--border,#36414b); }.grid { stroke:var(--border,#36414b); stroke-width:.5; }.zero { stroke:var(--text-muted,#81909d); stroke-dasharray:3 3; opacity:.7; }
.applied { fill:#ffce00; opacity:.10; pointer-events:none; }.applied.adjacent { fill:#8793a0; opacity:.06; }.trace { fill:none; stroke-width:1.5; pointer-events:none; }.trace-x { stroke:#68b8f7; }.trace-y { stroke:#efb763; }
.fixed-window { fill:#ffce00; fill-opacity:.08; stroke:#ffce00; stroke-opacity:.4; stroke-width:.6; }
.fixed-window.adjacent { fill:#8793a0; stroke:#8793a0; }
.window { fill:#ffce00; fill-opacity:.04; stroke:transparent; stroke-width:.6; cursor:grab; }.adjacent .window { fill:#8793a0; }.dragging .window { cursor:grabbing; }
.handle { cursor:ew-resize; outline:none; }.handle-hit { fill:none; stroke:transparent; stroke-width:10; pointer-events:stroke; }.handle-mark { fill:none; stroke:#ffce00; stroke-width:1.5; opacity:0; pointer-events:none; }.adjacent .handle-mark { stroke:#8793a0; }.handle:hover .handle-mark,.handle:focus-visible .handle-mark,.handle.active .handle-mark { opacity:1; }.window:focus-visible { stroke:#ffce00; stroke-width:2; outline:none; }.adjacent .window:focus-visible { stroke:#8793a0; }.unavailable { fill:var(--text-muted,#8d9bab); font-size:9px; }.pending { fill:var(--warn,#e6bd73); }
</style>
