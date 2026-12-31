<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, onUpdated, ref, shallowRef, useAttrs, useTemplateRef, watch, type HTMLAttributes, type PropType } from "vue";
import { frameLatest } from "../composables/liveInput";
import { isFocusedControlKey } from "./control-keys";
import { arrowHint, arrowSlider, cursorMeets, modifierScale, parseSliderEntry, readoutWidth, sliderStep, sliderTicks, snapSlider, stepDigits, typedArrow, typedArrowHint, type SliderEntry } from "./slider-step";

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
  /** Click the readout, press Enter, or type a number to edit in place. */
  editable: { type: Boolean, default: false },
  /** For a track in other units than its value (a logarithmic one): the text at the right, and what editing it sets. */
  entry: { type: Object as PropType<SliderEntry>, default: undefined },
});
const emit = defineEmits(["update:modelValue", "reset"]);
const element = useTemplateRef<HTMLElement>("el");
const attrs = useAttrs() as HTMLAttributes;
function sliderAttrs() {
  const { class: _class, style: _style, ...rest } = attrs;
  return rest;
}

const readoutDigits = computed(() => props.digits ?? props.maxFractionDigits ?? stepDigits(props.step));
const readout = computed(() => props.entry?.readout ?? props.modelValue.toFixed(readoutDigits.value));
const canEdit = computed(() => !props.disabled && (props.editable || !!props.entry));
const entryText = computed(() => props.entry ? String(Number(props.entry.value.toFixed(3))) : readout.value);
/** The number and its unit apart. */
const shown = computed(() => {
  const { entry } = props, tail = entry && ` ${entry.units}`;
  return !entry ? { text: readout.value, unit: props.unit }
    : tail && entry.readout.endsWith(tail) ? { text: entry.readout.slice(0, -tail.length), unit: entry.units } : { text: entry.readout, unit: undefined };
});
const readoutChars = computed(() => props.entry ? shown.value.text.length : readoutWidth(props.min, props.max, readoutDigits.value));

const draft = ref<string | null>(null);
/** Why the typed value was not taken, until it is edited again. */
const refusal = ref<string>();
watch(draft, () => { refusal.value = undefined; });
/** The text of a value that an arrow key has already committed. */
let stepped: string | undefined;
const editor = useTemplateRef<HTMLInputElement>("editor");

function startEdit(initial?: string) {
  if (!canEdit.value) return;
  endDrag();
  stepped = undefined;
  draft.value = initial ?? entryText.value;
  void nextTick(() => {
    editor.value?.focus();
    if (initial === undefined) editor.value?.select();
  });
}

/** A blur commits too, and leaves the focus where it goes: Tab takes one press. */
function finishEdit(commit: boolean, refocus = true) {
  if (draft.value === null) return;
  const text = draft.value;
  if (text === stepped) commit = false;
  const typed = text.trim() ? Number(text) : NaN;
  refusal.value = commit && Number.isFinite(typed) ? props.entry?.refuse?.(typed) : undefined;
  if (refusal.value) return;
  draft.value = null;
  if (commit && props.entry) {
    if (Number.isFinite(typed)) props.entry.commit(typed);
  } else if (commit) {
    const value = parseSliderEntry(text, props.min, props.max, readoutDigits.value, props.clamp);
    if (value !== null) emit("update:modelValue", value);
  }
  if (refocus) element.value?.focus({ preventScroll: true });
}

function editorKeydown(e: KeyboardEvent) {
  e.stopPropagation();
  if (e.key === "Enter") finishEdit(true);
  else if (e.key === "Escape") finishEdit(false);
  else if (!stepTyped(e)) return;
  e.preventDefault();
}

function stepTyped(e: KeyboardEvent) {
  if (!props.entry?.trackUnits || draft.value === null) return false;
  const { min, max, step } = props;
  const next = typedArrow(e, draft.value, props.entry.value, { min, max, step, digits: readoutDigits.value });
  if (next === undefined) return false;
  draft.value = stepped = String(next);
  props.entry.commit(next);
  return true;
}
const editorHint = computed(() => props.entry && [`Exact value in ${props.entry.units}; Enter commits, Esc cancels`,
  props.entry.trackUnits && typedArrowHint(props.step, readoutDigits.value)].filter(Boolean).join("\n"));

const editHint = computed(() => !canEdit.value ? undefined
  : ["Click to type an exact value", (!props.entry || props.entry.trackUnits) && arrowHint(props.step, readoutDigits.value)].filter(Boolean).join("\n"));

const trackWidth = ref(0);
watch(element, (track, _, onCleanup) => {
  if (!track) return;
  const observer = new ResizeObserver(() => { trackWidth.value = track.getBoundingClientRect().width; readTexts(); });
  observer.observe(track);
  onCleanup(() => observer.disconnect());
}, { flush: "post" });

function ratioOf(value: number) {
  const { min: l, max: r } = props;
  if (r === l) return 0.5;
  return (value - l) / (r - l);
}

/** Where the label and the value stand in the track: the glyphs, not the lanes they fill. */
const texts = shallowRef<[number, number][]>([]);
const intent = useTemplateRef<HTMLElement>("intent");
function readTexts() {
  const track = element.value?.getBoundingClientRect();
  if (!track?.width || !intent.value) return;
  const now = Array.from(intent.value.children).filter((child) => !child.matches(".track-marks, .infill, .cursor-line")).map((child): [number, number] => {
    const range = document.createRange(), lane = child.getBoundingClientRect();
    range.selectNodeContents(child);
    const text = range.getBoundingClientRect();
    return [Math.max(text.left, lane.left) - track.left, Math.min(text.right, lane.right) - track.left];
  });
  if (String(now) !== String(texts.value)) texts.value = now;
}
onMounted(readTexts);
onUpdated(readTexts);
const notched = computed(() => cursorMeets(ratioOf(props.modelValue), trackWidth.value, texts.value));

const cursorStyle = computed(() => {
  return {
    "--at": `${ratioOf(props.modelValue) * 100}%`,
  };
});

/** Closest marks; of two nearer than this the detent, then the major one stays. */
const MARK_SPACING_PX = 8;
const marks = computed(() => {
  const ticks = props.tickMarks === "none" ? [] : sliderTicks(
    props.min, props.max, sliderStep(props.step, 1, props.maxFractionDigits), trackWidth.value,
    props.tickMarks === "both",
  );
  const drawn: { ratio: number; major: boolean }[] = [];
  for (const { value, major } of [
    ...(props.detents ?? []).map((value) => ({ value, major: true })),
    ...ticks.filter((tick) => tick.major), ...ticks.filter((tick) => !tick.major),
  ]) {
    const ratio = ratioOf(value);
    if (ratio < 0 || ratio > 1 || drawn.some((mark) => Math.abs(mark.ratio - ratio) * trackWidth.value < MARK_SPACING_PX)) continue;
    drawn.push({ ratio, major });
  }
  return drawn;
});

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
/** Where a press on the readout began, until it moves: then it drags, else it edits. */
let pressedAt: { x: number; y: number } | undefined;
const DRAG_PX = 3;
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
  if (pressedAt) {
    if (Math.hypot(e.clientX - pressedAt.x, e.clientY - pressedAt.y) < DRAG_PX) return;
    pressedAt = undefined;
    dragging.value = true;
  }
  updateFromPointer(e);
}

function trackEnd(e: PointerEvent) {
  if (e.pointerId !== activePointer) return;
  const edits = !!pressedAt && e.type === "pointerup";
  endDrag();
  if (edits) startEdit();
}

function endDrag() {
  if (activePointer === undefined) return;
  const pointer = activePointer;
  activePointer = undefined;
  pressedAt = undefined;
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
  if (refusal.value) finishEdit(false, false); // gives way to a drag
  if (draft.value !== null) return;
  if (activePointer !== undefined || !focusFromPointer(e)) return;
  activePointer = e.pointerId;
  if (canEdit.value && e.target instanceof Element && e.target.closest(".edit-target")) pressedAt = { x: e.clientX, y: e.clientY };
  else dragging.value = true;
  if (e.isTrusted) element.value?.setPointerCapture(e.pointerId);
  window.addEventListener("pointermove", trackMove);
  window.addEventListener("pointerup", trackEnd);
  window.addEventListener("pointercancel", trackEnd);
  window.addEventListener("blur", endDrag);
  if (!pressedAt) updateFromPointer(e);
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
  if (refusal.value) finishEdit(false, false);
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
      if (!canEdit.value) return;
      startEdit();
      break;
    default:
      if (!canEdit.value || e.ctrlKey || e.metaKey || e.altKey || !/^[0-9.+-]$/.test(e.key)) return;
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
      :aria-valuetext="entry ? entry.readout : unit ? `${readout} ${unit}` : undefined"
      :aria-label="(attrs['aria-label'] as string | undefined) ?? label"
      :aria-disabled="disabled || undefined"
      :aria-keyshortcuts="!disabled && neutral !== undefined ? 'Backspace Delete' : undefined"
      @pointerdown="track"
      @lostpointercapture="trackEnd"
      @contextmenu.prevent="resetToNeutral"
      @keydown="handleKeydown"
      @blur="blur"
    >
      <div ref="intent" class="intent">
        <slot>
          <span v-if="label !== undefined || entry" class="label">{{ label }}</span>
          <span v-if="label !== undefined || entry" class="readout" :class="{ 'edit-target': canEdit }"
            :title="editHint"
            :style="{ minWidth: readoutChars + 'ch' }">
            <input v-if="draft !== null" ref="editor" v-model="draft" class="editor" inputmode="decimal"
              :aria-label="entry ? `${attrs['aria-label'] ?? label} exact value in ${entry.units}` : label"
              :class="{ 'ui-refused': refusal }" :aria-invalid="refusal ? true : undefined"
              :title="refusal ?? editorHint" :style="{ width: readoutChars + 'ch' }"
              @keydown="editorKeydown" @blur="finishEdit(true, false)" @pointerdown.stop />
            <template v-else>{{ shown.text }}</template><span v-if="shown.unit" class="text-unit">{{ shown.unit }}</span>
          </span>
        </slot>
        <div class="track-marks" aria-hidden="true">
          <div
            v-for="mark in marks"
            :key="mark.ratio"
            class="step-mark"
            :class="{ major: mark.major }"
            :style="{ '--at': `${mark.ratio * 100}%` }"
          ></div>
        </div>
        <div class="infill" :style="infillStyle"></div>
        <div class="cursor-line" :class="{ notched }" :style="cursorStyle"></div>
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
  max-inline-size: var(--w-slider);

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
  --ground: color-mix(in srgb, white 13.333%, var(--surface)); /* on what the slider stands on */
  position: relative;
  flex: 1 1 auto;
  min-width: 0;
  height: var(--h-control);
  border-radius: var(--radius);
  background-color: var(--ground);
  box-shadow: inset 0 0 0 1px var(--tint-4);
  outline: none;
  cursor: ew-resize;
  touch-action: pan-y;
  user-select: none;
  &[aria-disabled="true"] {
    cursor: not-allowed;
    color: var(--text-muted);
    touch-action: auto;
  }
  &:not([aria-disabled="true"]):is(:hover, .dragging, :focus-visible:not(.pointer-focused), .keyboard-active:focus) {
    --ground: color-mix(in srgb, white 20%, var(--surface));
  }
  &:not([aria-disabled="true"]):is(:focus-visible:not(.pointer-focused), .keyboard-active:focus):not(.dragging) {
    outline: 2px solid var(--theme, var(--accent));
    outline-offset: 0;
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
    gap: var(--sp-4);
    white-space: nowrap;
    border-radius: inherit;
    overflow: hidden;
    padding-inline: var(--sp-6);
    pointer-events: none;
    // The line passes behind the text: each glyph keeps a rim in the colour of the track. The fill
    // lies over both, in the colour of the text, so the rim is the fill's colour there.
    > :deep(:not(.track-marks, .infill, .cursor-line)) {
      position: relative;
      z-index: 1;
      -webkit-text-stroke: 3px var(--ground);
      paint-order: stroke fill;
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
  .step-mark {
    position: absolute;
    inset-block: 0;
    inset-inline-start: round(var(--at), 1px);
    inline-size: 1px;
    opacity: .35;
    pointer-events: none;
    background:
      linear-gradient(currentColor, currentColor) top / 100% 3px no-repeat,
      linear-gradient(currentColor, currentColor) bottom / 100% 3px no-repeat;
    &.major { opacity: .6; }
  }
  // Whole at every value, and inside both ends.
  .infill { z-index: 2; }
  // Two inward carets, at every value; the line joins them where it stands clear of the texts.
  .cursor-line {
    inset-inline-start: clamp(0px, round(calc(var(--at) - 3px), 1px), 100% - 6px);
    inline-size: 6px;
    background: currentColor;
    clip-path: polygon(0 0, 100% 0, 4px 2.67px, 4px calc(100% - 2.67px), 100% 100%, 0 100%, 2px calc(100% - 2.67px), 2px 2.67px);
    &.notched { clip-path: polygon(0 0, 100% 0, 50% 4px, 50% calc(100% - 4px), 100% 100%, 0 100%, 50% calc(100% - 4px), 50% 4px); }
  }
  .cursor {
    inset-inline-start: clamp(2px, round(calc(var(--at) - 1px), 1px), 100% - 4px);
    inline-size: 2px;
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
  .readout {
    display: inline-flex;
    justify-content: flex-end;
    gap: var(--sp-4);
    font-variant-numeric: tabular-nums;
  }
  .edit-target {
    block-size: 100%;
    align-items: center;
    pointer-events: auto;
  }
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
