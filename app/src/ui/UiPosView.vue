<script setup lang="ts">
import { computed, onBeforeUnmount, ref, useId, watch } from 'vue';
import { pointerObscured } from '../../lib/pointer-obscured';
import { frameLatest, useLocalEcho } from '../composables/liveInput';
import { titleWhileCut } from './cut-title';
import { arrowDelta, clamp, round } from './precision';
import { beginRelativeDrag, moveRelativeDrag, type Position, type RelativeDrag } from './pos-view-gesture';

export type { Position } from './pos-view-gesture';

const gridIntervals = 12;
const gridMargin = .75;
const gridSpan = gridIntervals + 2 * gridMargin;
const defaultGuardband = gridMargin / gridSpan;

const props = withDefaults(defineProps<{
  /** null: no known pose, so the pad stands dimmed without a marker and takes no input. */
  pos: Position | null;
  lim?: number;
  unit?: string;
  digits?: number;
  label?: string;
  tone?: string;
  color?: string;
  interactive?: boolean;
  disabled?: boolean;
  /** Takes input, and nothing follows it: drawn as a disabled one. */
  idle?: boolean;
  /** Without rails: the pad fills its place, and its page says where the mirror is. */
  bare?: boolean;
  step?: number;
  fineStep?: number;
  yDirection?: 'down' | 'up';
  guardband?: number;
  relativeFineRatio?: number;
}>(), { lim: 200, unit: 'V', digits: 1, label: 'Mirror position', step: 5, yDirection: 'down', relativeFineRatio: .25 });

const emit = defineEmits<{ move: [Position]; end: [reason: 'release' | 'cancel'] }>();
const pad = ref<HTMLElement>();
const travel = ref<SVGSVGElement>();
const descriptionId = useId();
const clipId = useId();
const gridId = useId();
const announcement = ref('');
const pointerId = ref<number>();
let relativeDrag: RelativeDrag | undefined;
const aiming = ref<{ target: Position; pointer?: Position }>();
/** The pad shows its focus ring. Arrow keys steer only then, and a pointer press takes it away. */
const ring = ref(false);
/** An arrow key held has moved the marker; letting go of it ends the move as a pointer's release does. */
let stepping = false;
const limit = computed(() => Number.isFinite(props.lim) && props.lim > 0 ? props.lim : 200);
const guardband = computed(() => {
  const ratio = props.guardband ?? defaultGuardband;
  return Number.isFinite(ratio) ? clamp(ratio, .05, .25) : defaultGuardband;
});
const fineRatio = computed(() => props.relativeFineRatio > 0 && props.relativeFineRatio <= 1 ? props.relativeFineRatio : .25);
const precision = computed(() => Number.isFinite(props.digits) ? clamp(Math.trunc(props.digits), 0, 6) : 1);
const known = computed(() => props.pos !== null);
const enabled = computed(() => props.interactive && !props.disabled && known.value);
const ySign = computed(() => props.yDirection === 'up' ? -1 : 1);
const steer = frameLatest((pos: Position) => emit('move', pos));
/** The marker follows the pointer, and hands over to the mirror after the release. */
const demanded = useLocalEcho<Position>(() => props.pos ?? { x: 0, y: 0 }, steer.push, {
  settleMs: 250, held: () => pointerId.value !== undefined,
});
const value = computed(() => ({ x: finite(demanded.value.x), y: finite(demanded.value.y) }));
const point = computed(() => ({ x: bound(value.value.x), y: bound(value.value.y) }));
const aim = computed(() => aiming.value && fromFractions(aiming.value.target));
const reticleAt = computed(() => aiming.value?.pointer ?? (aim.value && padFractions(aim.value)));
const readout = computed(() => aim.value ?? value.value);
const projection = computed(() => aim.value ?? point.value);
const limitReached = computed(() => Math.abs(value.value.x) >= limit.value || Math.abs(value.value.y) >= limit.value);
const box = computed(() => `${-limit.value} ${-limit.value} ${2 * limit.value} ${2 * limit.value}`);
const gridDotRadius = .06;
const gridOrigin = gridMargin - .5;
const gridBox = `0 0 ${gridSpan} ${gridSpan}`;
const gridAxes = `M0 ${gridSpan / 2}H${gridSpan} M${gridSpan / 2} 0V${gridSpan}`;
const gridField = computed(() => {
  const area = `M0 0H${gridSpan}V${gridSpan}H0Z`;
  const inset = guardband.value * gridSpan;
  const firstDot = gridMargin + Math.round(inset - gridMargin);
  // Keep the travel mapping continuous. Omit the dot if its ink meets the elbow.
  if (Math.SQRT2 * Math.abs(inset - firstDot) > gridDotRadius) return area;
  const firstCell = firstDot - .5;
  const lastCell = gridSpan - firstDot - .5;
  return `${area} M${firstCell} ${firstCell}h1v1h-1Z M${lastCell} ${firstCell}h1v1h-1Z
    M${lastCell} ${lastCell}h1v1h-1Z M${firstCell} ${lastCell}h1v1h-1Z`;
});
const travelCorners = computed(() => {
  const edge = limit.value;
  const pitch = 2 * edge / ((1 - 2 * guardband.value) * gridSpan);
  const inner = edge - pitch / 4;
  return `M${-edge} ${-inner}V${-edge}H${-inner} M${inner} ${-edge}H${edge}V${-inner}
    M${edge} ${inner}V${edge}H${inner} M${-inner} ${edge}H${-edge}V${inner}`;
});
const rails = computed(() => {
  const at = padFractions(projection.value);
  return [
    { side: 'top', axis: 'X', at: at.x, text: coordinate(readout.value.x) },
    { side: 'right', axis: '', at: at.y, text: percentage(readout.value.y) },
    { side: 'bottom', axis: '', at: at.x, text: percentage(readout.value.x) },
    { side: 'left', axis: 'Y', at: 1 - at.y, text: coordinate(readout.value.y) },
  ];
});
const cursorLines = 'M17 5v6 M17 23v6 M5 17h6 M23 17h6';
const gripCorners = 'M8 2H2v6 M26 2h6v6 M2 26v6h6 M32 26v6h-6';

function finite(value: number) { return Number.isFinite(value) ? value : 0; }
function bound(value: number) { return clamp(value, -limit.value, limit.value); }
function display(value: number, digits = precision.value) {
  const rounded = round(value, digits);
  return `${rounded > 0 ? '+' : rounded < 0 ? '−' : ''}${Math.abs(rounded).toFixed(digits)}`;
}
function coordinate(value: number) { return `${display(value)}${props.unit === '°' ? '°' : props.unit ? ` ${props.unit}` : ''}`; }
function percentage(value: number) { return `${display(100 * value / limit.value, 1)}%`; }
function description(pos: Position) {
  return `X ${coordinate(pos.x)} (${percentage(pos.x)}), Y ${coordinate(pos.y)} (${percentage(pos.y)})`;
}

function fractions(pos: Position) {
  return { x: (pos.x / limit.value + 1) / 2, y: (ySign.value * pos.y / limit.value + 1) / 2 };
}

function fromFractions(at: Position) {
  return { x: (2 * at.x - 1) * limit.value, y: (2 * at.y - 1) * limit.value * ySign.value };
}

function padFractions(pos: Position) {
  const { x, y } = fractions(pos);
  const inset = guardband.value;
  const span = 1 - 2 * inset;
  return { x: inset + span * x, y: inset + span * y };
}

function place({ x, y }: Position) {
  return { left: `${x * 100}%`, top: `${y * 100}%` };
}

function fractionAt(event: PointerEvent, bounds: DOMRect) {
  const x = (event.clientX - bounds.left) / bounds.width;
  const y = (event.clientY - bounds.top) / bounds.height;
  return { x: clamp(x, 0, 1), y: clamp(y, 0, 1) };
}

function absoluteAim(event: PointerEvent, bounds: DOMRect, surface: DOMRect) {
  return { target: fractionAt(event, bounds), pointer: fractionAt(event, surface) };
}

function visibleAim(event: PointerEvent) {
  const surface = pad.value;
  const rect = surface?.getBoundingClientRect();
  if (!rect?.width || !rect.height || event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) return;
  const bounds = travel.value?.getBoundingClientRect();
  if (bounds?.width && bounds.height && !pointerObscured(surface, event)) return absoluteAim(event, bounds, rect);
}

function cursor(event: PointerEvent) { return { x: event.clientX, y: event.clientY }; }

function relativeGain(event: PointerEvent) {
  return (event.shiftKey ? fineRatio.value : 1) * (event.altKey ? fineRatio.value : 1);
}

function hover(event: PointerEvent) {
  if (!enabled.value || pointerId.value !== undefined || event.pointerType === 'touch') return;
  aiming.value = visibleAim(event);
}

function leave() {
  if (pointerId.value === undefined) aiming.value = undefined;
}

function start(event: PointerEvent) {
  if (!enabled.value || pointerId.value !== undefined || !event.isPrimary || event.button !== 0 || !pad.value) return;
  const at = visibleAim(event);
  if (!at) return;
  event.preventDefault();
  announcement.value = '';
  pad.value.focus({ preventScroll: true });
  ring.value = stepping = false;
  pointerId.value = event.pointerId;
  if (event.isTrusted) pad.value.setPointerCapture(event.pointerId);
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', release);
  window.addEventListener('pointercancel', cancel);
  window.addEventListener('blur', cancelGesture);
  if (event.metaKey || event.ctrlKey) {
    relativeDrag = beginRelativeDrag(cursor(event), point.value, relativeGain(event));
    aiming.value = { target: fractions(relativeDrag.demanded) };
  } else {
    aiming.value = at;
    demanded.value = fromFractions(at.target);
  }
}

function move(event: PointerEvent) {
  if (event.pointerId !== pointerId.value) return;
  if (event.pointerType === 'mouse' && !(event.buttons & 1)) return finish('cancel');
  const covered = pointerObscured(pad.value, event);
  if (covered) {
    if (relativeDrag) relativeDrag = beginRelativeDrag(cursor(event), relativeDrag.demanded, relativeGain(event));
    return;
  }
  const bounds = travel.value?.getBoundingClientRect();
  if (!bounds?.width || !bounds.height) return;
  if (relativeDrag) {
    const span = 2 * limit.value;
    const unitsPerPixel = { x: span / bounds.width, y: ySign.value * span / bounds.height };
    relativeDrag = moveRelativeDrag(relativeDrag, cursor(event), relativeGain(event), unitsPerPixel, limit.value);
    aiming.value = { target: fractions(relativeDrag.demanded) };
    demanded.value = relativeDrag.demanded;
  } else {
    const surface = pad.value?.getBoundingClientRect();
    if (!surface?.width || !surface.height) return;
    const at = absoluteAim(event, bounds, surface);
    aiming.value = at;
    demanded.value = fromFractions(at.target);
  }
}

function release(event: PointerEvent) {
  if (event.pointerId !== pointerId.value) return;
  finish('release');
  aiming.value = enabled.value && event.pointerType !== 'touch' ? visibleAim(event) : undefined;
}

function cancel(event: PointerEvent) {
  if (event.pointerId === pointerId.value) finish('cancel');
}
function cancelGesture() { finish('cancel'); endSteps('cancel'); }

function contextMenu(event: MouseEvent) {
  if (enabled.value && (relativeDrag || event.ctrlKey)) event.preventDefault();
}

function finish(reason: 'release' | 'cancel') {
  const id = pointerId.value;
  if (id === undefined) return;
  pointerId.value = undefined;
  aiming.value = undefined;
  relativeDrag = undefined;
  if (pad.value?.hasPointerCapture(id)) pad.value.releasePointerCapture(id);
  window.removeEventListener('pointermove', move);
  window.removeEventListener('pointerup', release);
  window.removeEventListener('pointercancel', cancel);
  window.removeEventListener('blur', cancelGesture);
  if (reason === 'release') announcement.value = description(value.value);
  steer.flush();
  emit('end', reason);
}

watch(enabled, (available) => {
  if (!available) {
    cancelGesture();
    aiming.value = undefined;
    if (pad.value?.ownerDocument.activeElement === pad.value) pad.value?.blur();
  }
});
onBeforeUnmount(cancelGesture);

function focus() { ring.value = !!pad.value?.matches(':focus-visible'); }
function blur() {
  ring.value = false;
  endSteps('cancel');
}

function endSteps(reason: 'release' | 'cancel') {
  if (!stepping) return;
  stepping = false;
  steer.flush();
  emit('end', reason);
}

/** macOS says nothing of an arrow let go while Command is down, so Command's own release ends the steps too. */
function keyup(event: KeyboardEvent) {
  if (event.key.startsWith('Arrow') || event.key === 'Meta') endSteps('release');
}

function keydown(event: KeyboardEvent) {
  if (!enabled.value || !ring.value || event.target !== pad.value || pointerId.value !== undefined) return;
  const step = Number.isFinite(props.step) && props.step > 0 ? props.step : 5;
  const fine = props.fineStep && Number.isFinite(props.fineStep) && props.fineStep > 0 ? props.fineStep : step / 10;
  const delta = arrowDelta(event, step, fine);
  if (delta === undefined) return;
  event.preventDefault();
  stepping = true;
  const horizontal = event.key === 'ArrowLeft' || event.key === 'ArrowRight';
  const next = { ...point.value };
  if (horizontal) next.x = bound(round(next.x + delta, 8));
  else next.y = bound(round(next.y - ySign.value * delta, 8));
  demanded.value = next;
  announcement.value = description(next);
}
</script>

<template>
  <div class="ui-pos-view" :data-tone="tone"
    :style="{ '--pos-accent': color, '--pos-guardband': guardband, '--pos-radius': `${defaultGuardband * 100}%` }"
    :class="{ 'is-interactive': enabled, 'is-aiming': aim, 'is-dragging': pointerId !== undefined,
      'is-bare': bare, 'is-disabled': disabled || idle || !known, 'at-limit': limitReached }">
    <div class="pos-layout">
      <div ref="pad" class="pos-pad" :class="{ 'has-ring': ring }"
        :role="interactive ? 'group' : 'img'" :tabindex="enabled ? 0 : undefined"
        :aria-label="label" :aria-describedby="descriptionId" :aria-disabled="disabled || (interactive && !known) || undefined"
        :aria-keyshortcuts="enabled ? 'ArrowLeft ArrowRight ArrowUp ArrowDown' : undefined"
        @pointerenter="hover" @pointermove="hover" @pointerleave="leave"
        @pointerdown="start" @lostpointercapture="cancel" @contextmenu="contextMenu" @keydown="keydown" @keyup="keyup" @focus="focus" @blur="blur">
        <svg class="pos-graphic pos-grid" :viewBox="gridBox" aria-hidden="true">
          <defs>
            <pattern :id="gridId" :x="gridOrigin" :y="gridOrigin" width="1" height="1" patternUnits="userSpaceOnUse">
              <circle cx=".5" cy=".5" :r="gridDotRadius" class="pos-grid-dot" />
            </pattern>
          </defs>
          <path class="pos-axes" :d="gridAxes" />
          <path class="pos-grid-field" :d="gridField" :fill="`url(#${gridId})`" fill-rule="evenodd" />
        </svg>
        <svg ref="travel" class="pos-graphic pos-travel" :viewBox="box" aria-hidden="true">
          <defs>
            <clipPath :id="clipId"><rect :x="-limit" :y="-limit" :width="limit * 2" :height="limit * 2" /></clipPath>
          </defs>
          <g class="pos-overlay" :clip-path="`url(#${clipId})`">
            <g :transform="ySign < 0 ? 'scale(1 -1)' : undefined"><slot :lim="limit" :point="point" /></g>
          </g>
          <path v-if="enabled" class="pos-guide"
            :d="`M${-limit} ${projection.y * ySign}H${limit} M${projection.x} ${-limit}V${limit}`" />
          <g :clip-path="`url(#${clipId})`"><slot name="top" /></g>
          <path class="pos-travel-corners" :d="travelCorners" />
        </svg>
      </div>
      <div v-for="rail in known && !bare ? rails : []" :key="rail.side" class="pos-rail" :class="`pos-rail--${rail.side}`"
        :style="{ '--at': rail.at }" aria-hidden="true">
        <span class="pos-notching" />
        <span class="pos-reading" @pointerenter="titleWhileCut">
          <span v-if="rail.axis" class="pos-axis-name">{{ rail.axis }}</span>{{ rail.text }}
        </span>
      </div>
      <div v-if="$slots.note" class="pos-note"><slot name="note" /></div>
      <div class="pos-aim-layer" aria-hidden="true">
        <span v-if="known" class="pos-marker" :style="place(padFractions(point))" />
        <svg v-if="reticleAt" class="pos-reticle" :style="place(reticleAt)" viewBox="0 0 34 34">
          <path class="pos-keyline" :d="cursorLines" />
          <path :d="cursorLines" />
          <template v-if="pointerId !== undefined">
            <path class="pos-keyline" :d="gripCorners" />
            <path :d="gripCorners" />
          </template>
        </svg>
      </div>
    </div>
    <span :id="descriptionId" class="pos-sr">{{ known ? description(value) : 'Position unknown' }}.<template v-if="enabled"> Use the arrow keys to move. Shift moves faster. Control or Command makes fine adjustments. Hold Control or Command when pressing to start a relative drag. Shift and Alt each slow a relative drag.</template></span>
    <span v-if="interactive" class="pos-sr" role="status">{{ announcement }}</span>
  </div>
</template>

<style scoped>
.ui-pos-view {
  --pos-accent: var(--ui-accent, var(--accent-bright));
  --pos-text: var(--ui-text, var(--text));
  --pos-muted: var(--ui-muted, var(--text-muted));
  --pos-background: var(--ui-bg, var(--bg-app));
  --pos-surface: color-mix(in srgb, var(--pos-background), var(--pos-text) 1%);
  --pos-edge: var(--ui-border, var(--border-strong));
  container-type: inline-size;
  position: relative;
  inline-size: 100%;
  min-inline-size: 0;
  color: var(--pos-text);
}
.ui-pos-view[data-tone="left"] { --pos-accent: var(--app-left, var(--ui-accent, var(--role-l))); }
.ui-pos-view[data-tone="right"] { --pos-accent: var(--app-right, var(--ui-success, var(--role-r))); }
.ui-pos-view[data-tone="center"] { --pos-accent: var(--app-center, var(--ui-accent, var(--role-c))); }
.pos-layout {
  --pos-gutter: 16px;
  --pos-span: calc(100cqi - 2 * var(--pos-gutter));
  --pos-lane: 12px;
  --pos-lane-inset: calc((var(--pos-gutter) - var(--pos-lane)) / 2);
  --pos-reticle-size: clamp(22px, 10cqi, 32px);
  position: relative;
  aspect-ratio: 1;
}
.is-bare .pos-layout { --pos-gutter: 0px; }
.pos-pad, .pos-aim-layer {
  position: absolute;
  inset: var(--pos-gutter);
}
.pos-pad {
  --pos-pad-fill: var(--pos-surface);
  --pos-pad-edge: var(--pos-edge);
  --pos-pad-stroke: 1px;
  --pos-pad-shadow: rgb(0 0 0 / .1);
  user-select: none;
  -webkit-tap-highlight-color: transparent;
}
.is-interactive .pos-pad { cursor: none; touch-action: none; }
.is-aiming .pos-pad {
  --pos-pad-fill: color-mix(in srgb, var(--pos-background), var(--pos-text) 2%);
  --pos-pad-edge: color-mix(in srgb, var(--pos-edge), var(--pos-text) 20%);
  --pos-pad-shadow: color-mix(in srgb, var(--pos-text) 5%, transparent);
}
.is-dragging .pos-pad {
  --pos-pad-fill: color-mix(in srgb, var(--pos-background), var(--pos-text) 3%);
  --pos-pad-edge: color-mix(in srgb, var(--pos-edge), var(--pos-accent) 48%);
  --pos-pad-stroke: 2px;
  --pos-pad-shadow: color-mix(in srgb, var(--pos-accent) 11%, transparent);
}
.pos-pad:focus { outline: none; }
.pos-pad.has-ring::after {
  outline: 2px solid var(--ui-focus, var(--accent-bright));
  outline-offset: 2px;
}
.pos-graphic {
  position: absolute;
  display: block;
  pointer-events: none;
}
.pos-grid {
  inset: 0;
  inline-size: 100%;
  block-size: 100%;
  border-radius: var(--pos-radius);
}
.pos-travel {
  --pos-travel-inset: calc(var(--pos-guardband) * 100%);
  inset: var(--pos-travel-inset);
  inline-size: calc(100% - 2 * var(--pos-travel-inset));
  block-size: calc(100% - 2 * var(--pos-travel-inset));
  overflow: visible;
}
.pos-pad::before, .pos-pad::after {
  content: '';
  position: absolute;
  inset: 0;
  border-radius: var(--pos-radius);
  pointer-events: none;
}
.pos-pad::before { background: var(--pos-pad-fill); }
.pos-pad::after {
  box-shadow: inset 0 0 0 var(--pos-pad-stroke) var(--pos-pad-edge), inset 0 0 8px var(--pos-pad-shadow);
}
.is-disabled .pos-pad { opacity: .55; }
.pos-grid-dot { fill: var(--pos-muted); opacity: .42; }
.pos-axes, .pos-guide, .pos-travel-corners { vector-effect: non-scaling-stroke; fill: none; }
.pos-axes { stroke: var(--pos-edge); opacity: .36; }
.pos-travel-corners { stroke: var(--pos-muted); opacity: .5; }
.pos-guide { stroke: var(--pos-muted); stroke-dasharray: 2 4; opacity: 0; }
.is-aiming .pos-guide,
.pos-pad.has-ring .pos-guide { opacity: .36; }
.pos-aim-layer { pointer-events: none; }
.pos-marker, .pos-reticle {
  position: absolute;
  translate: -50% -50%;
}
.pos-marker {
  --marker-color: var(--pos-accent);
  display: grid;
  place-items: center;
  box-sizing: border-box;
  inline-size: 12px;
  block-size: 12px;
  border: 1.25px solid var(--marker-color);
  border-radius: 50%;
  background: var(--pos-surface);
  box-shadow: 0 0 0 1px var(--pos-surface);
}
.pos-marker::after {
  content: '';
  inline-size: 4px;
  block-size: 4px;
  border-radius: 50%;
  background: var(--marker-color);
}
.is-disabled .pos-marker { --marker-color: var(--pos-muted); }
.at-limit .pos-marker { --marker-color: var(--ui-warning, var(--warn)); }
.pos-reticle {
  inline-size: var(--pos-reticle-size);
  block-size: var(--pos-reticle-size);
  fill: none;
  stroke: #fff;
  stroke-width: 1.4px;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.pos-reticle path { vector-effect: non-scaling-stroke; }
.pos-reticle .pos-keyline { stroke: #18191c; stroke-width: 3.4px; }
.is-dragging .pos-reticle { stroke-width: 1.8px; }
.pos-rail {
  position: absolute;
  left: var(--pos-gutter);
  inline-size: var(--pos-span);
  block-size: var(--pos-lane);
  pointer-events: none;
  font: var(--fs-label)/var(--pos-lane) var(--font-mono);
  font-variant-numeric: tabular-nums;
}
.pos-rail--top { top: var(--pos-lane-inset); }
.pos-rail--bottom { bottom: var(--pos-lane-inset); }
.pos-rail--left, .pos-rail--right { top: calc(50% - var(--pos-lane) / 2); }
.pos-rail--left { left: calc(var(--pos-lane-inset) + (var(--pos-lane) - var(--pos-span)) / 2); rotate: -90deg; }
.pos-rail--right { left: auto; right: calc(var(--pos-lane-inset) + (var(--pos-lane) - var(--pos-span)) / 2); rotate: 90deg; }
.pos-rail--right, .pos-rail--bottom { color: var(--pos-muted); }
.pos-notching {
  position: absolute;
  left: calc(var(--at) * 100%);
  top: calc(var(--pos-gutter) - var(--pos-lane-inset) - 3px);
  inline-size: 1px;
  block-size: 3px;
  translate: -50% 0;
  background: var(--pos-muted);
  opacity: .55;
}
.pos-rail--bottom .pos-notching { top: auto; bottom: calc(var(--pos-gutter) - var(--pos-lane-inset) - 3px); }
.pos-reading {
  position: absolute;
  left: calc(var(--at) * 100%);
  inline-size: max-content;
  max-inline-size: 100%;
  box-sizing: border-box;
  padding-inline: 1px;
  /* Position is in rail units. Translation mixes label width and the available
     distance to each end, so the label never leaves the rail at either limit. */
  translate: clamp(calc(-1 * var(--at) * var(--pos-span)), -50%, calc((1 - var(--at)) * var(--pos-span) - 100%)) 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  pointer-events: auto;
}
.pos-axis-name { color: var(--pos-muted); margin-inline-end: 3px; }
/* Inside the upper right corner on every pad: a reading may stand anywhere on its rail. */
.pos-note {
  position: absolute;
  inset: calc(var(--pos-gutter) + var(--sp-4)) calc(var(--pos-gutter) + var(--sp-6)) auto auto;
  font: var(--fs-label)/var(--h-table-row) var(--font-mono);
}
.is-disabled .pos-reading { color: var(--pos-muted); }
.pos-sr {
  position: absolute;
  inline-size: 1px;
  block-size: 1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}
</style>
