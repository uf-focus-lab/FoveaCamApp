<script setup lang="ts">
import { computed, ref } from 'vue';
import { angleDisplayDigits, convertAngle, type AngleUnit } from './angle-units';
import { frameLatest } from '../composables/liveInput';
import { isFocusedControlKey } from './control-keys';
import { arrowDelta, clamp, round, wrap } from './precision';
import UiIcon from './UiIcon.vue';
import UiNumberField from './UiNumberField.vue';

const props = withDefaults(defineProps<{
  modelValue: number;
  kind: 'phase' | 'direction';
  label?: string;
  title?: string;
  input?: boolean;
  annotations?: 'left' | 'right';
  swappableUnit?: boolean;
  /** Map a non-angular value across one full turn. */
  cyclicUnit?: string;
  min: number;
  max: number;
  digits: number;
  step: number;
  /** Clockwise position of zero, measured from the right-hand side. */
  zeroAngle?: number;
  /** Native-unit reset value for Backspace, Delete, Home and context-click. */
  neutral?: number;
  continuousPointer?: boolean;
  /** Optional scan-specific arrow stepping in native units. */
  keyboardAngle?: (angle: number, direction: -1 | 1, fine: boolean) => number;
}>(), { input: undefined });
const emit = defineEmits<{ 'update:modelValue': [number] }>();
const unitModel = defineModel<AngleUnit>('unit');
const pad = ref<SVGSVGElement>();
const gesture = ref<{ id: number; x: number; y: number; dragged: boolean }>();
const hoverInner = ref(false);
const phase = computed(() => props.kind === 'phase');
const nativeUnit = computed<AngleUnit>(() => phase.value ? 'rad' : 'deg');
const unit = computed(() => unitModel.value ?? nativeUnit.value);
const cycle = computed(() => props.max - props.min);
const toDisplay = (value: number) => props.cyclicUnit ? value : convertAngle(value, nativeUnit.value, unit.value);
const min = computed(() => toDisplay(props.min));
const max = computed(() => toDisplay(props.max));
const displayDigits = computed(() => props.cyclicUnit ? props.digits : angleDisplayDigits(props.digits, nativeUnit.value, unit.value));
const showInput = computed(() => props.input ?? (props.title !== undefined));
const side = computed(() => props.title !== undefined || showInput.value ? props.annotations ?? 'left' : undefined);
const label = computed(() => props.label ?? props.title ?? (phase.value ? 'Phase' : 'Direction'));
const sourceMax = computed(() => (Math.ceil(props.max * 10 ** props.digits) - 1) / 10 ** props.digits);
const displayMax = computed(() => toDisplay(sourceMax.value));
const shown = computed(() => clamp(props.modelValue, min.value, displayMax.value));
const zeroAngle = computed(() => props.zeroAngle ?? (phase.value ? -90 : 0));
const zeroTick = computed(() => wrap(zeroAngle.value + 90, 0, 360));
const rotation = computed(() => (props.cyclicUnit
  ? 360 * (props.modelValue - props.min) / cycle.value
  : convertAngle(props.modelValue, unit.value, 'deg')) + zeroAngle.value);
const ticks = Array.from({ length: 24 }, (_, index) => index * 15);
const ringInner = 24;
const outerRadius = 32;
const dragThreshold = 4;

function point(event: PointerEvent) {
  const box = pad.value!.getBoundingClientRect();
  const x = (event.clientX - box.left) * 72 / box.width - 36;
  const y = (event.clientY - box.top) * 72 / box.height - 36;
  return { x, y, radius: Math.hypot(x, y) };
}

const turn = frameLatest((value: number) => emit('update:modelValue', value));
function setAngle(event: PointerEvent) {
  const { x, y, radius } = point(event);
  if (radius < 5) return;
  const degrees = Math.atan2(y, x) * 180 / Math.PI - zeroAngle.value;
  if (props.cyclicUnit) {
    const next = round(props.min + cycle.value * degrees / 360, props.digits);
    turn.push(wrap(next, props.min, props.max));
    return;
  }
  const nativeAngle = phase.value
    ? convertAngle(degrees, 'deg', 'rad')
    : event.ctrlKey || event.metaKey ? degrees : Math.round(degrees);
  const angle = wrap(nativeAngle, props.min, props.max);
  turn.push(convertAngle(
    phase.value && !props.continuousPointer ? clamp(round(angle, props.digits), props.min, sourceMax.value) : angle,
    nativeUnit.value, unit.value,
  ));
}

function reverse() {
  const halfTurn = props.cyclicUnit ? round(cycle.value / 2, props.digits) : convertAngle(180, 'deg', unit.value);
  emit('update:modelValue', wrap(props.modelValue + halfTurn, min.value, max.value));
}

function start(event: PointerEvent) {
  if (event.button !== 0 || gesture.value || !pad.value || point(event).radius > outerRadius) return;
  event.preventDefault();
  pad.value.focus({ preventScroll: true });
  gesture.value = { id: event.pointerId, x: event.clientX, y: event.clientY, dragged: false };
  pad.value.setPointerCapture(event.pointerId);
}

function move(event: PointerEvent) {
  const active = gesture.value;
  const { radius } = point(event);
  hoverInner.value = radius < ringInner && event.pointerType !== 'touch';
  if (active?.id !== event.pointerId) return;
  if (Math.hypot(event.clientX - active.x, event.clientY - active.y) >= dragThreshold) active.dragged = true;
  if (active.dragged) setAngle(event);
}

function release(event: PointerEvent) {
  const active = gesture.value;
  if (active?.id !== event.pointerId) return;
  const { radius } = point(event);
  if (active.dragged || Math.hypot(event.clientX - active.x, event.clientY - active.y) >= dragThreshold) {
    setAngle(event);
  } else if (radius < ringInner) {
    reverse();
  } else if (radius <= outerRadius) {
    setAngle(event);
  }
  turn.flush();
  gesture.value = undefined;
}

function cancel(event: PointerEvent) {
  if (gesture.value?.id !== event.pointerId) return;
  turn.flush();
  gesture.value = undefined;
}

function updateUnit(next: string | undefined) {
  if (next === 'rad' || next === 'deg') unitModel.value = next;
}

function resetToNeutral() {
  if (props.neutral === undefined) return;
  emit('update:modelValue', toDisplay(props.neutral));
}

function resetFromContext(event: MouseEvent) {
  if (props.neutral === undefined) return;
  event.preventDefault();
  resetToNeutral();
}

function keydown(event: KeyboardEvent) {
  if (!isFocusedControlKey(event, pad.value)) return;
  if (event.key === 'Backspace' || event.key === 'Delete' || (event.key === 'Home' && props.neutral !== undefined)) {
    if (props.neutral === undefined || gesture.value) return;
    event.preventDefault();
    if (!event.repeat) resetToNeutral();
    return;
  }
  if (event.key === ' ' || event.key === 'Enter') {
    event.preventDefault();
    if (!event.repeat) reverse();
    return;
  }
  const delta = arrowDelta(event, props.step, 10 ** -props.digits);
  const angle = props.cyclicUnit ? props.modelValue : convertAngle(props.modelValue, unit.value, nativeUnit.value);
  if (delta !== undefined && props.keyboardAngle) {
    event.preventDefault();
    const next = props.keyboardAngle(angle, delta < 0 ? -1 : 1, event.ctrlKey || event.metaKey);
    emit('update:modelValue', convertAngle(wrap(next, props.min, props.max), nativeUnit.value, unit.value));
    return;
  }
  const current = round(angle, props.digits);
  const value = event.key === 'Home' ? props.min
    : event.key === 'End' ? sourceMax.value
    : delta === undefined ? undefined : round(current + delta, props.digits);
  if (value === undefined) return;
  event.preventDefault();
  const wrapped = wrap(value, props.min, round(sourceMax.value + 10 ** -props.digits, props.digits));
  const bounded = clamp(round(wrapped, props.digits), props.min, sourceMax.value);
  emit('update:modelValue', toDisplay(bounded));
}
</script>

<template>
  <div class="dial-control" :data-annotations="side">
    <div v-if="side" class="annotations" :data-readout="showInput">
      <span v-if="title !== undefined" class="dial-title">{{ title }}</span>
      <UiNumberField
        v-if="showInput"
        :model-value="modelValue"
        :label="label"
        :unit="cyclicUnit ?? unit"
        :swappable-unit="swappableUnit"
        :bounds-unit="cyclicUnit ? undefined : nativeUnit"
        :min="props.min"
        :max="props.max"
        :digits="digits"
        :step="props.step"
        variant="invisible"
        wrap
        @update:model-value="emit('update:modelValue', $event)"
        @update:unit="updateUnit"
      />
    </div>
    <svg
      ref="pad"
      class="dial"
      :class="{ dragging: gesture?.dragged, reversing: hoverInner && !gesture?.dragged }"
      viewBox="0 0 72 72"
      tabindex="0"
      role="slider"
      :aria-label="label"
      :aria-valuenow="shown"
      :aria-valuemin="min"
      :aria-valuemax="displayMax"
      :aria-valuetext="`${shown.toFixed(displayDigits)} ${cyclicUnit ?? (unit === 'rad' ? 'radians' : 'degrees')}`"
      :aria-keyshortcuts="neutral === undefined ? 'Space Enter' : 'Space Enter Home Backspace Delete'"
      @pointerdown="start"
      @pointermove="move"
      @pointerleave="hoverInner = false"
      @pointerup="release"
      @pointercancel="cancel"
      @lostpointercapture="cancel"
      @keydown="keydown"
      @contextmenu="resetFromContext"
    >
      <circle class="face" cx="36" cy="36" :r="outerRadius" />
      <path
        v-for="tick in ticks"
        :key="tick"
        :d="tick % 30 === 0 ? `M36 4V${36 - ringInner}` : 'M36 4v4.5'"
        :transform="`rotate(${tick} 36 36)`"
        :class="['tick', { major: tick % 30 === 0, zero: tick === zeroTick }]"
      />
      <g :transform="`rotate(${rotation} 36 36)`">
        <path v-if="phase" class="indicator" d="M36 36h20" />
        <path v-else class="indicator" d="M19 36h38m-7-5 7 5-7 5" />
        <circle v-if="phase" class="point" cx="56" cy="36" r="2.5" />
        <UiIcon class="reverse-mark" name="reverse" :size="20" x="26" y="26" />
      </g>
      <circle class="point" cx="36" cy="36" r="1.6" />
    </svg>
  </div>
</template>

<style scoped>
.dial-control { display: inline-flex; align-items: center; gap: var(--sp-4); max-width: 100%; }
.annotations {
  --dial-note-padding: var(--sp-4);
  --dial-note-gap: var(--sp-2);
  --dial-unit-width: 24px;
  --dial-warning-width: 12px;
  display: grid;
  grid-auto-rows: 1fr;
  align-items: center;
  min-width: 0;
  min-height: 41px;
  width: max-content;
  line-height: 1.2;
}
.dial-control[data-annotations="right"] .annotations { order: 1; }
.dial-title { padding-inline: var(--dial-note-padding); color: var(--ui-muted); font-weight: var(--fw-text); overflow-wrap: anywhere; }
.dial-control[data-annotations="left"] .dial-title { text-align: end; }
.dial-control .annotations[data-readout="true"] .dial-title {
  padding-inline-start: calc(1px + var(--dial-note-padding));
  text-align: start;
}
.dial-control[data-annotations="left"] .annotations[data-readout="true"] .dial-title {
  padding-inline-start: calc(1px + var(--dial-note-padding) + var(--dial-note-gap) + var(--dial-warning-width));
}
.dial-control[data-annotations="left"] .annotations :deep(.number) { justify-self: end; }
.annotations :deep(.ui-field-validation) { flex-basis: var(--dial-warning-width); }
.dial-control[data-annotations="right"] .annotations :deep(.ui-field-validation) { order: 1; margin-inline-start: auto; }
.annotations :deep(.well) {
  width: calc(var(--ui-field-value-capacity) + var(--dial-unit-width) + var(--dial-warning-width)
    + 2 * (var(--dial-note-padding) + var(--dial-note-gap) + 1px));
  max-width: 100%;
  padding-inline: var(--dial-note-padding);
  min-height: 21px;
  gap: var(--dial-note-gap);
}
.annotations :deep(.number[data-variant="invisible"] input) {
  width: var(--ui-field-value-capacity);
  min-width: 1ch;
  max-width: var(--ui-field-value-capacity);
  text-align: start;
}
@supports (field-sizing: content) {
  .annotations :deep(.number[data-variant="invisible"] input) { width: auto; field-sizing: content; }
}
.annotations :deep(.unit) { inline-size: var(--dial-unit-width); block-size: var(--h-caption); padding-inline: 0; text-align: center; line-height: var(--h-caption); }
.dial { display: block; flex: none; width: 46px; aspect-ratio: 1; border-radius: 50%; touch-action: none; cursor: crosshair; }
.dial.reversing { cursor: pointer; }
.dial:focus-visible { outline: 2px solid var(--ui-focus); outline-offset: 0; }
.face { fill: var(--ui-bg); stroke: var(--ui-border); }
.dial:hover .face, .dial.dragging .face { stroke: var(--ui-accent); }
.tick { stroke: var(--ui-muted); stroke-width: 1.15; opacity: .55; }
.tick.major { stroke-width: 1.3; opacity: 1; }
.tick.zero, .indicator {
  fill: none;
  stroke: var(--ui-accent);
  stroke-width: 1.5;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.tick.zero { stroke-linecap: butt; }
.reverse-mark { color: var(--ui-muted); opacity: 0; pointer-events: none; }
.reversing .reverse-mark { opacity: .85; }
.point { fill: var(--ui-accent); }
</style>
