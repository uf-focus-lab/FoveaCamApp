<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, useTemplateRef, watch } from "vue";
import type { Point2d, Rect, Size } from "core/Geometry";
import type { FrameFeed } from "@lib/orchestrator/client";
import { THEME } from "@lib/camera-config";
import ElementSize from "@lib/element-size";
import type { StreamFaults } from "@lib/orchestrator/stream-faults";
import StreamView from "@src/components/StreamView.vue";
import CameraFault from "@src/components/CameraFault.vue";
import type { RollingField } from "./planner/field";
import type { TargetRefusal } from "./planner/refusal";
import { targetFaultTitle } from "./fault-title";
import type { OverlayPath } from "./mirror-paths";
import { fieldOutline, badgePositions, calloutPosition, centerOf, centeredBox, fixedAim, foveaBox, seedBox, widePoint,
  type TargetBadge } from "./rolling-view";

const props = defineProps<{
  feed?: FrameFeed | null;
  faults: StreamFaults;
  region: RollingField | null;
  steeringEyes?: "L" | "R" | "stereo" | "either";
  frame: Size;
  marks: Array<TargetBadge & { box: Rect | null; patch: Rect | null; aim: Point2d | null; enabled: boolean; tracked: boolean; autoSelected: boolean; eyes: "L" | "R" | "stereo"; fault?: TargetRefusal }>;
  selected: number;
  hovered?: string;
  paths: readonly OverlayPath[];
  canAdd: boolean;
}>();
const emit = defineEmits<{ place: [box: Rect]; drag: [box: Rect | undefined]; select: [id: string] }>();
const area = new ElementSize(useTemplateRef("boundsNode"));
const tip = new ElementSize(useTemplateRef("tipNode"));
const unit = computed(() => Math.max(props.frame.width / area.width, props.frame.height / area.height));
const highlighted = computed(() => props.marks.find(m => m.id === props.hovered));
const current = computed(() => props.marks[props.selected]);
const exposures = computed(() => {
  const focus = highlighted.value ?? current.value;
  return focus?.enabled ? props.paths.filter(path => path.id === focus.id) : [];
});
const outline = computed(() => props.region && fieldOutline(props.region, props.steeringEyes ?? "stereo"));
const draft = ref<Rect>();
const selectedBox = computed(() => current.value?.box);
const labels = computed(() => badgePositions(props.marks.map(m => m.box), props.selected, unit.value));
const held = ref<{ left: number; top: number }>();
const anchor = computed(() => selectedBox.value && area.width
  ? calloutPosition(selectedBox.value, props.frame, area, tip,
      props.marks.flatMap((m, i) => m.box && i !== props.selected ? [m.box] : [])) : { left: 0, top: 0 });
const position = computed(() => held.value ?? anchor.value);
/** What a press on the picture does now. */
const gesture = computed(() => {
  const target = current.value;
  if (!props.region || (target ? target.autoSelected : !props.canAdd)) return undefined;
  if (!target) return "Click to add a target";
  return target.tracked ? "Drag to move the tracked region · Shift-drag to draw a new one" : "Click or drag to aim the target · click another to choose it";
});
let start: Point2d | undefined;
let offset: Point2d | undefined;
let pressed = false;
let resize = false;
let hitId: string | undefined;

function reset() {
  pressed = false;
  if (draft.value) emit("drag", undefined);
  start = offset = undefined;
  hitId = undefined;
  draft.value = held.value = undefined;
  resize = false;
}
onMounted(() => window.addEventListener("blur", reset));
onUnmounted(() => window.removeEventListener("blur", reset));
watch(() => current.value?.id, (_, previous) => {
  if (previous !== undefined) reset();
});

function begin(e: MouseEvent) {
  if (e.target instanceof HTMLCanvasElement) {
    reset();
    pressed = e.button === 0;
    resize = e.shiftKey;
  }
}

function place(point: Point2d | null) {
  if (!pressed) return;
  if (!point) {
    if (draft.value) emit("place", draft.value);
    else if (hitId) emit("select", hitId);
    reset();
    return;
  }
  if (!props.region || !props.feed) return;
  const box = current.value?.patch ?? current.value?.box;
  if (!start) {
    const delta = (b: Rect) => Math.hypot(point.x - centerOf(b).x, point.y - centerOf(b).y);
    const hit = props.marks.filter(({ box: b }) => b && point.x >= b.x && point.x <= b.x + b.width &&
      point.y >= b.y && point.y <= b.y + b.height).sort((a, b) => delta(a.box!) - delta(b.box!))[0];
    if (hit?.autoSelected || current.value?.autoSelected) {
      reset();
      if (hit) emit("select", hit.id);
      return;
    }
    start = point;
    if (!current.value) {
      if (props.canAdd) emit("place", foveaBox(point, props.region, "stereo"));
      return;
    }
    if (!resize && hit) hitId = hit.id;
    if (!box) return;
    if (current.value.tracked && Math.hypot(point.x - box.x - box.width, point.y - box.y - box.height) < unit.value * 6) {
      resize = true;
      start = { x: box.x, y: box.y };
    } else if (hitId === current.value.id) {
      offset = { x: point.x - centerOf(box).x, y: point.y - centerOf(box).y };
    }
  }
  if (!box) return;
  if (!draft.value && hitId && Math.hypot(start.x - point.x, start.y - point.y) < unit.value * 2) return;
  if (current.value.tracked && resize) {
    draft.value = seedBox(start, point, box, props.frame);
  } else {
    const center = { x: point.x - (offset?.x ?? 0), y: point.y - (offset?.y ?? 0) };
    const clamped = widePoint(fixedAim(center, { x: 0, y: 0 }, props.region, props.steeringEyes), props.region);
    draft.value = current.value.tracked ? centeredBox(clamped, box, props.frame)
      : foveaBox(clamped, props.region, current.value.eyes);
  }
  emit("drag", draft.value);
}
</script>

<template>
  <StreamView title="Center Wide" :fullscreen="false" :projectable="false" :feed="feed" :theme="THEME.C" :drags="gesture"
    class="wide" :class="{ placing: region && (current ? !current.autoSelected : canAdd), moving: draft }" aria-label="Center Wide"
    @mousedown.capture="begin" @update:model-value="place">
    <template #title><slot name="header" /></template>
    <template #suffix>
      <CameraFault role="C" :faults="faults" />
      <div ref="boundsNode" class="bounds">
        <div v-if="selectedBox && feed && !current.autoSelected" ref="tipNode" class="callout"
          :style="{ left: position.left + 'px', top: position.top + 'px', '--tint': current.color }"
          @mouseenter="held = anchor" @mouseleave="held = undefined" @mousedown.stop>
          <slot name="tooltip" />
        </div>
      </div>
    </template>
    <template #default>
      <g v-if="region && area.width" fill="none">
        <polygon :points="outline ?? undefined" stroke="#ffffff70" stroke-width="1" stroke-dasharray="3 4" vector-effect="non-scaling-stroke" />
        <g stroke-linecap="round" stroke-linejoin="round">
          <template v-for="path in paths" :key="'asked:' + path.eye + path.id">
            <polyline v-if="path.asked" class="asked" :data-eye="path.eye" :points="path.asked" :stroke="path.color"
              stroke-width="1.4" stroke-opacity=".5" stroke-dasharray="2 5" vector-effect="non-scaling-stroke" />
          </template>
          <template v-for="path in exposures" :key="'exposed:' + path.eye">
            <circle v-if="path.stationary" class="exposed" :data-eye="path.eye" :stroke="path.color"
              :cx="path.stationary.x" :cy="path.stationary.y" :r="unit * (path.eye === 'L' ? 4.5 : 7)"
              stroke-width="2" vector-effect="non-scaling-stroke" />
            <polyline v-else class="exposed" :data-eye="path.eye" :points="path.exposure" :stroke="path.color"
              stroke-width="4.5" stroke-opacity=".65" vector-effect="non-scaling-stroke" />
          </template>
          <polyline v-for="path in paths" :key="path.eye + path.id" class="trajectory" :data-eye="path.eye"
            :points="path.points" :stroke="path.color" stroke-width="1.6" vector-effect="non-scaling-stroke" />
        </g>
        <template v-for="(mark, i) in marks" :key="mark.id">
          <g v-if="mark.box" :color="mark.color" :opacity="i === selected ? 1 : mark.enabled ? 0.82 : 0.42"
            :transform="'translate(' + mark.box.x + ' ' + mark.box.y + ')'">
            <rect :width="mark.box.width"
              :height="mark.box.height"
              stroke="currentColor" :stroke-width="i === selected ? 2 : 1" :stroke-dasharray="mark.enabled ? undefined : '4 3'"
              vector-effect="non-scaling-stroke" />
            <g v-if="labels.has(i)" :transform="`translate(${labels.get(i)!.x} ${labels.get(i)!.y}) scale(${unit})`">
              <rect width="17" height="17" rx="2" fill="currentColor" />
              <text x="8.5" y="13" text-anchor="middle" font-size="12" font-weight="600" fill="#101317">{{ mark.number }}</text>
              <g v-if="mark.fault" class="fault" transform="translate(19 0)">
                <title>{{ targetFaultTitle(mark.fault) }}</title>
                <rect width="17" height="17" rx="2" />
                <path d="M5 5l7 7m0-7l-7 7" />
              </g>
            </g>
            <circle v-if="mark.aim" :cx="mark.aim.x - mark.box.x" :cy="mark.aim.y - mark.box.y"
              :r="unit * 2.2" stroke="currentColor" stroke-width="1.5" vector-effect="non-scaling-stroke" />
            <g v-if="mark.patch && i === selected && !mark.autoSelected"
              :transform="'translate(' + (mark.patch.x - mark.box.x) + ' ' + (mark.patch.y - mark.box.y) + ')'">
              <rect :width="mark.patch.width" :height="mark.patch.height" stroke="currentColor"
                stroke-dasharray="3 3" vector-effect="non-scaling-stroke" />
              <rect :x="mark.patch.width - 3 * unit" :y="mark.patch.height - 3 * unit"
                :width="6 * unit" :height="6 * unit" fill="currentColor" />
            </g>
          </g>
        </template>
        <rect v-if="highlighted?.box" class="linked-box" v-bind="highlighted.box"
          :stroke="highlighted.color" stroke-width="2.5" :fill="highlighted.color" fill-opacity=".09"
          vector-effect="non-scaling-stroke" />
      </g>
    </template>
  </StreamView>
</template>

<style scoped>
.wide { margin: 0 !important; width: 100%; aspect-ratio: var(--frame-ratio); flex: none; container: wide / inline-size; }
/* The caption row of the other pages: its controls are as high as its text. */
.wide :deep(> .title) { height: var(--header); box-sizing: border-box; padding-block: var(--sp-8) 0; white-space: nowrap; }
.wide :deep(> .title .title-slot) { gap: inherit; overflow-x: auto; scrollbar-width: thin; }
.wide :deep(.title-slot .wide-tools) { flex: 1; min-width: max-content; justify-content: flex-end; }
.placing :deep(canvas) { cursor: crosshair; }
.moving :deep(canvas) { cursor: grabbing; }
.fault rect { fill: var(--danger); }
.fault path { stroke: #fff; stroke-width: 2; }
.trajectory { stroke-dasharray: 4 8; animation: march 600ms linear infinite; }
.trajectory[data-eye="R"] { animation-delay: -300ms; }
@keyframes march { to { stroke-dashoffset: -12; } }
@media (prefers-reduced-motion: reduce) {
  .trajectory { animation-play-state: paused; }
}
@container wide (width < 625px) {
  .wide :deep(.loop-rate) { display: none; }
}
/* The caption stays whole: the room before a control gives way to it. */
@container wide (width < 850px) {
  .wide :deep(:is(.loop-rate, .path-toggle)) { margin-inline-start: 0; }
}
@container wide (width < 700px) {
  .wide :deep(> .title > .title-text) { display: none; }
  .wide :deep(.wide-tools) { gap: var(--sp-4); }
  .wide :deep(.wide-tools .well) { padding-inline: var(--sp-4); }
  .wide :deep(.wide-tools .number) { max-width: var(--w-label); }
  /* It is in the menu. Project stays: it is the drag handle. */
  .wide :deep(> .title > .fullscreen) { display: none; }
}
.bounds { pointer-events: none; position: absolute; inset: 0; z-index: 2; }
.callout { position: absolute; width: fit-content; display: grid; gap: var(--sp-4);
  padding: var(--sp-4); border-radius: var(--radius); border: 1px solid color-mix(in srgb, var(--tint) 75%, transparent);
  background: #17181bed; box-shadow: 0 2px 10px #0007; opacity: .3; pointer-events: auto;
  transition: opacity 120ms ease; }
.callout:is(:hover, :focus-within) { opacity: 1; }
.moving .callout { opacity: .16; }
.moving .callout :deep(.compact) { pointer-events: none; }
</style>
