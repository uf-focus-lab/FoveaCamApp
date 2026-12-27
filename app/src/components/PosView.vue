<!-- ---------------------------------------------------------
 * Copyright (c) 2026 Yuxuan Zhang, web-dev@z-yx.cc
 * This source code is licensed under the MIT license.
 * You may find the full license in project root directory.
 --------------------------------------------------------- -->

<script setup lang="ts">
import { ref, computed, getCurrentInstance, onBeforeUnmount, useTemplateRef, watch } from "vue";
import { pointerObscured } from "@lib/pointer-obscured";
import { frameLatest, useLocalEcho } from "@src/composables/liveInput";

export type Pos = { x: number; y: number };
/** Per-instance id for the slot clip (several pads share a document). */
const clipId = `posview-clip-${(getCurrentInstance()?.uid ?? 0).toString(36)}`;
const emit = defineEmits<{ (e: "select", v: Pos | null): void }>();
const canvas = useTemplateRef("canvas");

// INTERACTIVE only when a parent actually listens for `select` — four
// consumers use PosView as a pure display (disparity-scope, multi-fovea,
// profiler, extrinsic PRV), and an unconditional crosshair + mousedown-track
// there would be a false affordance / phantom drag.
// Declared emits don't appear in useAttrs(), so read the vnode props.
const listening = computed(
  () => !!(getCurrentInstance()?.vnode.props as { onSelect?: unknown } | null)?.onSelect,
);

const props = defineProps<{
  /** null: no known pose — the pad draws without a head. */
  pos: Pos | null;
  lim?: number;
  thickness?: number;
  fontSize?: number;
  color?: string;
  unit?: string;
  /** Fraction digits of the readouts. */
  digits?: number;
}>();
const drag = ref(false);
const select = frameLatest((pos: Pos) => emit("select", pos));
/** The marker follows the pointer, and hands over to the mirror after the release. */
const head = useLocalEcho<Pos>(() => props.pos ?? { x: 0, y: 0 }, select.push, {
  settleMs: 250, held: () => drag.value,
});
const interactive = computed(() => listening.value && props.pos !== null);
const hover = ref(false);
const active = computed(() => hover.value || drag.value);
const color = computed(() => (active.value ? props.color || "white" : "gray"));
const lim = computed(() => props.lim || 200);
const fontSize = computed(() => props.fontSize || lim.value * 0.07);
const T = computed(() => props.thickness || fontSize.value * 0.1);
const unit = computed(() => props.unit || "V");
// Radius of the entire SVG canvas
const r = computed(() => lim.value + T.value + fontSize.value * 2);
// Radius of the position marker
const R = computed(() => T.value * 4);
const viewBox = computed(() => {
  const l = r.value;
  return [-l, -l, l * 2, l * 2];
});

const variables = computed(() => ({
  "--color": color.value,
  "--F": fontSize.value.toString(),
  "--T": T.value.toString(),
  "--R": R.value.toString(),
}));

function crossHair() {
  const lines: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
  const l = lim.value;
  const r = R.value * 2;
  const { x, y } = head.value;
  const t = T.value;
  const attrs = {
    stroke: color.value,
    "stroke-dasharray": `${t * 4} ${t * 4}`,
    "stroke-width": T.value,
  };
  if (y - r > -l) lines.push({ x1: x, y1: y - r, x2: x, y2: -l, ...attrs });
  if (y + r < l) lines.push({ x1: x, y1: y + r, x2: x, y2: +l, ...attrs });
  // Horizontal line: left segment
  if (x - r > -l) lines.push({ x1: x - r, y1: y, x2: -l, y2: y, ...attrs });
  // Horizontal line: right segment
  if (x + r < l) lines.push({ x1: x + r, y1: y, x2: +l, y2: y, ...attrs });
  return lines;
}

function dots() {
  const result: Pos[] = [];
  const l = lim.value;
  for (let i = -0.9; i <= 0.9; i += 0.1) {
    for (let j = -0.9; j <= 0.9; j += 0.1) {
      result.push({ x: i * l, y: j * l });
    }
  }
  return result;
}

function format(v: number, unit: string, radix: number = 1) {
  const s = Math.abs(v).toFixed(radix) + unit;
  if (v > 0) return "+" + s;
  if (v < 0) return "-" + s;
  return " " + s;
}

function trackUntilRelease(e: MouseEvent) {
  if (!(e.buttons & 1)) return untrack();
  // Obscuration gate: a drag under
  // an overlaying element (drawer/dialog) pauses — skip the emit, keep the
  // drag alive (mouseup above still ends it; off-edge drags still clamp).
  if (pointerObscured(canvas.value, e)) return;
  // Compute position
  const el = canvas.value;
  if (!el) return console.warn("No SVG element found");
  const rect = el.getBoundingClientRect();
  const w = rect.width / 2;
  const h = rect.height / 2;
  const dx = e.clientX - (rect.left + w);
  const dy = e.clientY - (rect.top + h);
  const d = r.value; // SVG Canvas half size
  const l = lim.value; // Logical limit area half size
  const kx = d / w;
  const ky = d / h;
  function clamp(v: number) {
    if (v < -l) return -l;
    else if (v > l) return l;
    else return v;
  }
  head.value = { x: clamp(dx * kx), y: clamp(dy * ky) };
}

function untrack() {
  drag.value = false;
  window.removeEventListener("mousemove", trackUntilRelease);
  window.removeEventListener("mouseup", trackUntilRelease);
  window.removeEventListener("blur", untrack);
  select.flush();
  emit("select", null);
}

function track(e: MouseEvent) {
  if (!interactive.value) return; // display-only consumer: no phantom drag
  drag.value = true;
  window.addEventListener("mousemove", trackUntilRelease);
  window.addEventListener("mouseup", trackUntilRelease);
  window.addEventListener("blur", untrack);
  trackUntilRelease(e);
}
function abandon() {
  if (drag.value) untrack();
}
watch(interactive, on => { if (!on) abandon(); });
onBeforeUnmount(abandon);
</script>

<template>
  <svg
    ref="canvas"
    :viewBox="viewBox.join(' ')"
    :style="variables"
    :class="{ interactive, dragging: drag, headless: !pos }"
    @mouseenter="hover = true"
    @mouseleave="hover = false"
  >
    <!-- Canvas Area -->
    <rect
      class="surface"
      :x="-lim"
      :y="-lim"
      :width="lim * 2"
      :height="lim * 2"
      stroke="gray"
      :stroke-width="T"
      @mousedown="track"
    />
    <!-- Decorations -->
    <circle
      v-for="({ x, y }, i) in dots()"
      :key="i"
      :cx="x"
      :cy="y"
      :r="T / 2"
      fill="white"
      opacity="0.4"
    />
    <!-- Slots: clipped to the pad so an overlay near the travel limit cannot
         paint over the readouts or spill past the viewport. -->
    <clipPath :id="clipId">
      <rect :x="-lim" :y="-lim" :width="lim * 2" :height="lim * 2" />
    </clipPath>
    <g :clip-path="`url(#${clipId})`">
      <slot></slot>
    </g>
    <!-- Dashed lines -->
    <template v-if="pos">
    <line v-for="(line, i) in crossHair()" :key="i" v-bind="line" />
    <!-- Position text -->
    <g style="pointer-events: all">
      <text
        :x="head.x"
        :y="-lim - 1.4 * fontSize"
        :font-size="fontSize"
        text-anchor="middle"
        dominant-baseline="central"
        fill="var(--color)"
      >
        {{ format(head.x, unit, digits ?? 1) }}
      </text>
      <text
        :x="head.x"
        :y="+lim + 1.4 * fontSize"
        :font-size="fontSize"
        text-anchor="middle"
        dominant-baseline="central"
        fill="var(--color)"
      >
        {{ format((100 * head.x) / lim, "%") }}
      </text>
      <text
        :x="-head.y"
        :y="-lim - 1.4 * fontSize"
        :font-size="fontSize"
        text-anchor="middle"
        dominant-baseline="central"
        fill="var(--color)"
        transform="rotate(-90)"
      >
        {{ format(head.y, unit, digits ?? 1) }}
      </text>
      <text
        :x="+head.y"
        :y="-lim - 1.4 * fontSize"
        :font-size="fontSize"
        text-anchor="middle"
        dominant-baseline="central"
        fill="var(--color)"
        transform="rotate(+90)"
      >
        {{ format((100 * head.y) / lim, "%") }}
      </text>
    </g>
    <!-- Marker -->
    <circle
      v-if="interactive"
      class="position-handle"
      :cx="head.x"
      :cy="head.y"
      :r="R * 1.8"
      :stroke-width="T"
      aria-hidden="true"
    />
    <circle
      :cx="head.x"
      :cy="head.y"
      :r="R"
      fill="var(--color)"
      stroke-width="1"
    />
    </template>
    <!-- Top slot -->
    <slot name="top"></slot>
  </svg>
</template>

<style scoped lang="scss">
svg {
  font-family: var(--font-mono);
  --reactive-color: gray;

  &:hover,
  &:active {
    --reactive-color: var(--color);
  }

  user-select: none;
  pointer-events: none;
  & > text {
    pointer-events: all;
  }
}
.surface { cursor: default; pointer-events: all; }
.headless { opacity: 0.4; }
.interactive {
  .surface { cursor: grab; }
  .surface:hover { fill: color-mix(in srgb, var(--color) 5%, black); }
  .position-handle { fill: none; stroke: var(--color); }
  &.dragging .surface {
    cursor: grabbing;
    fill: color-mix(in srgb, var(--color) 9%, black);
  }
}
</style>
