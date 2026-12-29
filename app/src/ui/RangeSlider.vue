<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, useAttrs, useTemplateRef, watch, type HTMLAttributes, type PropType } from "vue";
import { frameLatest } from "../composables/liveInput";
import { isFocusedControlKey } from "./control-keys";
import { arrowSlider, modifierScale, parseSliderEntry, readoutWidth, sliderStep, sliderTicks, snapSlider, stepDigits } from "./slider-step";

defineOptions({ inheritAttrs: false });

const props = defineProps({
  modelValue: {
    type: Number,
    required: true,
  },
  min: {
    type: Number,
    required: false,
    default: 0,
  },
  max: {
    type: Number,
    required: false,
    default: 100,
  },
  step: {
    type: Number,
    required: false,
    default: 1,
  },
  /** Limit emitted input values to the readout precision. */
  maxFractionDigits: { type: Number, default: undefined },
  /** Optional default value, used as the fill anchor and reset target. */
  neutral: { type: Number, default: undefined },
  externalReset: Boolean,
  /** Optional ticks on the same zero-anchored grid as unmodified input. */
  tickMarks: { type: String as PropType<"none" | "major" | "both">, default: "none" },
  disabled: {
    type: Boolean,
    required: false,
    default: false,
  },
  clamp: {
    type: Boolean,
    required: false,
    default: true,
  },
  color: {
    type: String,
    required: false,
    default: "currentColor",
  },
  /** Opt-in snap targets in model-value units. Mouse drags landing within
   *  0.5% of the min–max span lock to the detent exactly; keyboard steps and
   *  reset are unaffected. Each detent draws a static tick. */
  detents: {
    type: Array as PropType<number[]>,
    required: false,
    default: undefined,
  },
  /** Name drawn inside the bar; the value and unit sit at its right. */
  label: { type: String, default: undefined },
  unit: { type: String, default: undefined },
  /** Readout decimals; defaults to maxFractionDigits, else the step's decimals. */
  digits: { type: Number, default: undefined },
  /** Double-click the readout, press Enter, or type a number to edit in place. */
  editable: { type: Boolean, default: false },
});
const emit = defineEmits(["update:modelValue", "reset"]);
const element = useTemplateRef<HTMLElement>("el");
const attrs = useAttrs() as HTMLAttributes;
function sliderAttrs() {
  const { class: _class, style: _style, ...rest } = attrs;
  return rest;
}

const readoutDigits = computed(() => props.digits ?? props.maxFractionDigits ?? stepDigits(props.step));
const readout = computed(() => props.modelValue.toFixed(readoutDigits.value));
const readoutChars = computed(() => readoutWidth(props.min, props.max, readoutDigits.value));

const draft = ref<string | null>(null);
const editor = useTemplateRef<HTMLInputElement>("editor");

function startEdit(initial?: string) {
  if (!props.editable || props.disabled) return;
  endDrag();
  draft.value = initial ?? readout.value;
  void nextTick(() => {
    editor.value?.focus();
    if (initial === undefined) editor.value?.select();
  });
}

function finishEdit(commit: boolean) {
  if (draft.value === null) return;
  const value = commit ? parseSliderEntry(draft.value, props.min, props.max, readoutDigits.value, props.clamp) : null;
  draft.value = null;
  if (value !== null) emit("update:modelValue", value);
  element.value?.focus({ preventScroll: true });
}

function editorKeydown(e: KeyboardEvent) {
  e.stopPropagation();
  if (e.key === "Enter") finishEdit(true);
  else if (e.key === "Escape") finishEdit(false);
  else return;
  e.preventDefault();
}

function focusReadout(e: PointerEvent) {
  if (!props.editable || props.disabled) return;
  e.stopPropagation();
  focusFromPointer(e);
}

const trackWidth = ref(0);
watch([element, () => props.tickMarks], ([el, mode], _, onCleanup) => {
  trackWidth.value = 0;
  if (!el || mode === "none") return;
  trackWidth.value = el.clientWidth;
  const observer = new ResizeObserver(([entry]) => {
    trackWidth.value = entry.contentRect.width;
  });
  observer.observe(el);
  onCleanup(() => observer.disconnect());
});

function ratioOf(value: number) {
  const { min: l, max: r } = props;
  if (r === l) return 0.5;
  return (value - l) / (r - l);
}

const cursorStyle = computed(() => {
  return {
    left: `${ratioOf(props.modelValue) * 100}%`,
  };
});

const marks = computed(() =>
  props.tickMarks === "none" ? [] : sliderTicks(
    props.min, props.max, sliderStep(props.step, 1, props.maxFractionDigits), trackWidth.value,
    props.tickMarks === "both",
  ),
);

const detentStyles = computed(() =>
  (props.detents ?? [])
    .map(ratioOf)
    .filter((r) => r >= 0 && r <= 1)
    .map((r) => ({ left: `${r * 100}%` })),
);

const infillStyle = computed(() => {
  const a = ratioOf(props.modelValue);
  const b = ratioOf(props.neutral ?? props.min);
  const l = Math.min(a, b);
  const r = Math.max(a, b);
  return {
    left: `${l * 100}%`,
    right: `${(1 - r) * 100}%`,
  };
});

function clamp(value: number) {
  if (!props.clamp) return value;
  const { min: l, max: r } = props;
  const [a, b] = [Math.min(l, r), Math.max(l, r)];
  return Math.max(a, Math.min(b, value));
}

const DETENT_SNAP_SPAN = 0.005;
function snap(value: number) {
  const detents = props.detents;
  if (!detents?.length) return value;
  let best = value;
  let bestDist = Math.abs(props.max - props.min) * DETENT_SNAP_SPAN;
  for (const d of detents) {
    const dist = Math.abs(value - d);
    if (dist <= bestDist) [best, bestDist] = [d, dist];
  }
  return best;
}

const dragging = ref(false);
const pointerFocused = ref(false);
const keyboardActive = ref(false);
let activePointer: number | undefined;
const slide = frameLatest((value: number) => emit("update:modelValue", value));

function updateFromPointer(e: PointerEvent) {
  const rect = element.value?.getBoundingClientRect();
  if (!rect?.width) return;
  const { min, max } = props;
  const ratio = (e.clientX - rect.left) / rect.width;
  const step = sliderStep(props.step, modifierScale(e), props.maxFractionDigits);
  const value = snapSlider(min + ratio * (max - min), step);
  slide.push(clamp(snap(value)));
}

function trackMove(e: PointerEvent) {
  if (e.pointerId !== activePointer) return;
  if (e.pointerType === "mouse" && !(e.buttons & 1)) {
    endDrag();
    return;
  }
  updateFromPointer(e);
}

function trackEnd(e: PointerEvent) {
  if (e.pointerId === activePointer) endDrag();
}

function endDrag() {
  if (activePointer === undefined) return;
  const pointer = activePointer;
  activePointer = undefined;
  const el = element.value;
  if (el?.hasPointerCapture(pointer)) el.releasePointerCapture(pointer);
  dragging.value = false;
  slide.flush();
  window.removeEventListener("pointermove", trackMove);
  window.removeEventListener("pointerup", trackEnd);
  window.removeEventListener("pointercancel", trackEnd);
  window.removeEventListener("blur", endDrag);
}

function focusFromPointer(e: PointerEvent) {
  if (props.disabled || e.button !== 0 || !e.isPrimary) return false;
  e.preventDefault();
  keyboardActive.value = false;
  pointerFocused.value = true;
  element.value?.focus({ preventScroll: true });
  return true;
}

function track(e: PointerEvent) {
  if (draft.value !== null) return;
  if (activePointer !== undefined || !focusFromPointer(e)) return;
  activePointer = e.pointerId;
  dragging.value = true;
  if (e.isTrusted) element.value?.setPointerCapture(e.pointerId);
  window.addEventListener("pointermove", trackMove);
  window.addEventListener("pointerup", trackEnd);
  window.addEventListener("pointercancel", trackEnd);
  window.addEventListener("blur", endDrag);
  updateFromPointer(e);
}

function blur(e: FocusEvent) {
  if (e.relatedTarget && e.relatedTarget === editor.value) return;
  pointerFocused.value = false;
  keyboardActive.value = false;
  endDrag();
}

watch(() => props.disabled, (disabled) => {
  if (!disabled) return;
  slide.drop();
  draft.value = null;
  pointerFocused.value = false;
  keyboardActive.value = false;
  endDrag();
});
onBeforeUnmount(endDrag);

function increment(direction: number, scale: number) {
  const step = sliderStep(props.step, scale, props.maxFractionDigits);
  direction *= Math.sign(props.max - props.min) || 1;
  emit("update:modelValue", clamp(arrowSlider(props.modelValue, step, direction)));
}

function resetToNeutral() {
  if (props.disabled || props.neutral === undefined) return;
  if (props.externalReset) emit("reset");
  else emit("update:modelValue", clamp(props.neutral));
}

function handleKeydown(e: KeyboardEvent) {
  if (props.disabled || !isFocusedControlKey(e, element.value)) return;
  const scale = modifierScale(e);
  switch (e.key) {
    case "ArrowLeft":
    case "ArrowDown":
      increment(-1, scale);
      break;
    case "ArrowRight":
    case "ArrowUp":
      increment(1, scale);
      break;
    case "Home":
      emit("update:modelValue", props.min);
      break;
    case "End":
      emit("update:modelValue", props.max);
      break;
    case "Backspace":
    case "Delete":
      if (props.neutral === undefined) return;
      if (!e.repeat) resetToNeutral();
      break;
    case "Enter":
      if (!props.editable) return;
      startEdit();
      break;
    default:
      if (!props.editable || e.ctrlKey || e.metaKey || e.altKey || !/^[0-9.+-]$/.test(e.key)) return;
      startEdit(e.key);
  }
  e.preventDefault();
  keyboardActive.value = true;
}
</script>

<template>
  <div
    class="range-slider-control"
    :class="attrs.class"
    :style="[{ color }, attrs.style]"
    @pointerdown.self="focusFromPointer"
  >
    <div
      v-bind="sliderAttrs()"
      ref="el"
      class="range-slider"
      :class="{ dragging, 'pointer-focused': pointerFocused, 'keyboard-active': keyboardActive }"
      role="slider"
      :tabindex="disabled ? undefined : 0"
      :aria-valuemin="Math.min(min, max)"
      :aria-valuemax="Math.max(min, max)"
      :aria-valuenow="modelValue"
      :aria-valuetext="unit ? `${readout} ${unit}` : undefined"
      :aria-label="(attrs['aria-label'] as string | undefined) ?? label"
      :aria-disabled="disabled || undefined"
      :aria-keyshortcuts="!disabled && neutral !== undefined ? 'Backspace Delete' : undefined"
      @pointerdown="track"
      @lostpointercapture="trackEnd"
      @contextmenu.prevent="resetToNeutral"
      @keydown="handleKeydown"
      @blur="blur"
    >
      <div class="intent">
        <slot>
          <span v-if="label !== undefined" class="label">{{ label }}</span>
          <span v-if="label !== undefined" class="readout" :class="{ 'edit-target': editable && !disabled }"
            :style="{ minWidth: readoutChars + 'ch' }" @pointerdown="focusReadout" @dblclick="startEdit()">
            <input v-if="draft !== null" ref="editor" v-model="draft" class="editor" inputmode="decimal"
              :aria-label="label" :style="{ width: readoutChars + 'ch' }"
              @keydown="editorKeydown" @blur="finishEdit(true)" @pointerdown.stop @dblclick.stop />
            <template v-else>{{ readout }}</template><span v-if="unit" class="unit">{{ unit }}</span>
          </span>
        </slot>
        <div class="track-marks" aria-hidden="true">
          <div
            v-for="mark in marks"
            :key="mark.value"
            class="step-mark"
            :class="{ major: mark.major }"
            :style="{ left: `${ratioOf(mark.value) * 100}%` }"
          ></div>
          <div v-for="(t, i) in detentStyles" :key="i" class="detent" :style="t"></div>
        </div>
        <div class="infill" :style="infillStyle"></div>
        <div class="cursor-line" :style="cursorStyle"></div>
      </div>
      <div class="cursor" :style="cursorStyle"></div>
    </div>
  </div>
</template>

<style lang="scss" scoped>
.range-slider-control {
  position: relative;
  display: flex;
  align-items: center;
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  padding-block: var(--range-slider-hit, 2px);

  &:has(> .range-slider:not([aria-disabled="true"])) {
    // Optional focus-only target. The parent layout reserves the space.
    &::before,
    &::after {
      content: "";
      position: absolute;
      inset-inline: 0;
      block-size: var(--range-slider-focus-rail, 0px);
    }
    &::before { inset-block-end: 100%; }
    &::after { inset-block-start: 100%; }
  }
}
.range-slider {
  position: relative;
  flex: 1 1 auto;
  min-width: 0;
  height: var(--range-slider-height, 2em);
  border-radius: var(--range-slider-radius, 4px);
  opacity: 0.8;
  background-color: var(--tint-2);
  box-shadow: var(--range-slider-border-shadow, 0 0 0 1px var(--tint-4));
  outline: none;
  cursor: ew-resize;
  touch-action: pan-y;
  user-select: none;
  &[aria-disabled="true"] {
    cursor: not-allowed;
    opacity: 1;
    color: var(--text-muted);
    touch-action: auto;
  }
  &:not([aria-disabled="true"]):is(:hover, .dragging, :focus-visible:not(.pointer-focused), .keyboard-active:focus) {
    opacity: 1;
  }
  &:not([aria-disabled="true"]):is(:focus-visible:not(.pointer-focused), .keyboard-active:focus):not(.dragging) {
    outline: 2px solid var(--theme, var(--accent));
    outline-offset: var(--range-slider-outline-offset, 1px);
  }
  .intent {
    position: absolute;
    left: 0;
    right: 0;
    top: 0;
    bottom: 0;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1ch;
    white-space: nowrap;
    border-radius: inherit;
    overflow: hidden;
    padding-inline: var(--range-slider-inline-padding, 1ch);
    pointer-events: none;
    > :deep(:not(.track-marks, .infill, .cursor-line)) {
      position: relative;
      z-index: 1;
    }
    > :deep(:first-child) {
      flex: 1 1 auto;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    > :deep(:not(:first-child, .track-marks, .infill, .cursor-line)) {
      flex: 0 0 auto;
      white-space: nowrap;
    }
  }
  .track-marks {
    position: absolute;
    inset: 0;
    pointer-events: none;
  }
  .infill,
  .cursor-line,
  .cursor {
    position: absolute;
    top: 0;
    bottom: 0;
    pointer-events: none;
  }
  .infill {
    background-color: color-mix(in srgb, var(--range-slider-fill, currentColor) 22%, transparent);
  }
  &[aria-disabled="true"] :is(.infill, .cursor-line, .track-marks) { opacity: .55; }
  .cursor-line { background: currentColor; }
  .step-mark,
  .detent {
    --mark-height: 4px;
    --mark-paint: linear-gradient(currentColor, currentColor);
    position: absolute;
    top: 0;
    bottom: 0;
    width: 1px;
    transform: translateX(-50%);
    pointer-events: none;
    background:
      var(--mark-paint) top / 100% var(--mark-height) no-repeat,
      var(--mark-paint) bottom / 100% var(--mark-height) no-repeat;
  }
  .step-mark:not(.major) { opacity: .6; }
  .detent { width: 2px; }
  .cursor-line,
  .cursor {
    width: 0.2ch;
    transform: translateX(-50%);
  }
  .cursor {
    // Triangles above and below the slider body (outside)
    &::before,
    &::after {
      content: "";
      position: absolute;
      display: block;
      width: 0;
      height: 0;
      background: none;
      border-inline: var(--range-slider-marker-half-width, 3px) solid transparent;
      left: 50%;
      transform: translateX(-50%);
      opacity: 0;
    }
    &::before {
      top: calc(-1px - var(--range-slider-marker-height, 3px));
      border-top: var(--range-slider-marker-height, 3px) solid currentColor;
    }
    &::after {
      bottom: calc(-1px - var(--range-slider-marker-height, 3px));
      border-bottom: var(--range-slider-marker-height, 3px) solid currentColor;
    }
  }
  &:not([aria-disabled="true"]):is(.dragging, :focus-visible:not(.pointer-focused), .keyboard-active:focus) {
    .cursor::before,
    .cursor::after {
      opacity: 1;
    }
  }
  // Behind text only its ends show.
  .intent:not(:has(> .track-marks:first-child)) .cursor-line {
    background: linear-gradient(currentColor 0 16%, transparent 16% 84%, currentColor 84%);
  }
  .readout {
    display: inline-flex;
    justify-content: flex-end;
    gap: .5ch;
    font-variant-numeric: tabular-nums;
  }
  .edit-target {
    block-size: 100%;
    align-items: center;
    pointer-events: auto;
    cursor: text;
  }
  .unit { opacity: .7; }
  .editor {
    pointer-events: auto;
    box-sizing: content-box;
    padding: 0;
    border: 0;
    outline: none;
    border-bottom: 1px solid currentColor;
    background: transparent;
    color: inherit;
    font: inherit;
    text-align: right;
    cursor: text;
  }
}
</style>
