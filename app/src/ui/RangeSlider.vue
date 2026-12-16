<script setup lang="ts">
import { computed, onBeforeUnmount, ref, useAttrs, useTemplateRef, watch, type HTMLAttributes, type PropType } from "vue";
import { isFocusedControlKey } from "./control-keys";
import { arrowSlider, modifierScale, sliderStep, sliderTicks, snapSlider } from "./slider-step";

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
});
const emit = defineEmits(["update:modelValue"]);
const element = useTemplateRef<HTMLElement>("el");
const attrs = useAttrs() as HTMLAttributes;
function sliderAttrs() {
  const { class: _class, style: _style, ...rest } = attrs;
  return rest;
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

function updateFromPointer(e: PointerEvent) {
  const rect = element.value?.getBoundingClientRect();
  if (!rect?.width) return;
  const { min, max } = props;
  const ratio = (e.clientX - rect.left) / rect.width;
  const step = sliderStep(props.step, modifierScale(e), props.maxFractionDigits);
  const value = snapSlider(min + ratio * (max - min), step);
  emit("update:modelValue", clamp(snap(value)));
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

function blur() {
  pointerFocused.value = false;
  keyboardActive.value = false;
  endDrag();
}

watch(() => props.disabled, (disabled) => {
  if (disabled) blur();
});
onBeforeUnmount(endDrag);

function increment(direction: number, scale: number) {
  const step = sliderStep(props.step, scale, props.maxFractionDigits);
  direction *= Math.sign(props.max - props.min) || 1;
  emit("update:modelValue", clamp(arrowSlider(props.modelValue, step, direction)));
}

function resetToNeutral() {
  if (props.disabled || props.neutral === undefined) return;
  emit("update:modelValue", clamp(props.neutral));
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
    default:
      return;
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
      :aria-disabled="disabled || undefined"
      :aria-keyshortcuts="!disabled && neutral !== undefined ? 'Backspace Delete' : undefined"
      @pointerdown="track"
      @lostpointercapture="trackEnd"
      @contextmenu.prevent="resetToNeutral"
      @keydown="handleKeydown"
      @blur="blur"
    >
      <div class="intent">
        <slot></slot>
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
    opacity: 0.5;
    filter: grayscale(0.5);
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
  .infill { background-color: var(--range-slider-fill, currentColor); }
  .cursor-line { background-color: currentColor; }
  // The infill blends with the marks underneath it just like the inline text.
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
  .infill {
    mix-blend-mode: exclusion;
  }
}
</style>
