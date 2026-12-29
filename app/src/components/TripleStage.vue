<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, watch } from "vue";
import type { Point2d } from "core/Geometry";
import { ROLE, THEME } from "@lib/camera-config";
import type { FrameFeed } from "@lib/orchestrator/client";
import StreamView from "./StreamView.vue";
import UiIcon from "@src/ui/UiIcon.vue";

type Role = "L" | "C" | "R";
type Pointer = { x: number; y: number; width: number; height: number; buttons: number } | null;

const props = defineProps<{
  /** Streams in stage order; a role without a key is not drawn. */
  streams: Partial<Record<Role, FrameFeed | null | undefined>>;
  /** Marker points per role, in stream pixels. */
  points?: Partial<Record<Role, readonly Point2d[] | undefined>>;
  /** Remembers the dock's height and state under this name. */
  dockKey: string;
}>();
const emit = defineEmits<{ pointer: [role: Role, event: Pointer] }>();

const roles = computed(() => (["L", "C", "R"] as const).filter((role) => role in props.streams));

// Each stream fits its cell at the frame's aspect, so the outline hugs the image.
const cells = reactive<Partial<Record<Role, { width: number; height: number }>>>({});
const observer = new ResizeObserver((entries) => {
  for (const { target, contentRect } of entries) {
    cells[(target as HTMLElement).dataset.role as Role] = { width: contentRect.width, height: contentRect.height };
  }
});
onBeforeUnmount(() => observer.disconnect());
function observe(el: unknown) {
  if (el instanceof HTMLElement) observer.observe(el);
}
function fit(role: Role) {
  const cell = cells[role];
  if (!cell) return { flush: true, width: "0px", height: "0px" };
  const [h, w] = props.streams[role]?.shape ?? [3, 4];
  const scale = Math.min(cell.width / w, cell.height / h);
  const width = Math.floor(w * scale);
  return { flush: true, width: `${width}px`, height: `${Math.floor(h * scale)}px`, style: { "--title-outset": `${(cell.width - width) / 2}px` } };
}

const MIN = 64, STEP = 16;
const stored = (() => {
  try {
    return JSON.parse(localStorage.getItem("triple-stage:" + props.dockKey) ?? "null");
  } catch {
    return null;
  }
})() as { open: boolean; height: number } | null;
const open = ref(stored?.open ?? false);
const height = ref(Math.max(MIN, stored?.height ?? 96));
watch([open, height], () =>
  localStorage.setItem("triple-stage:" + props.dockKey, JSON.stringify({ open: open.value, height: height.value })));

const stage = ref<HTMLElement>();
const maxHeight = () => Math.max(MIN, (stage.value?.clientHeight ?? 600) - 160);
const resize = (to: number) => (height.value = Math.round(Math.min(maxHeight(), Math.max(MIN, to))));

let drag: { id: number; y: number; from: number; moved: boolean } | undefined;
function grab(e: PointerEvent) {
  if (e.button !== 0) return;
  (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  drag = { id: e.pointerId, y: e.clientY, from: open.value ? height.value : 0, moved: false };
}
function move(e: PointerEvent) {
  if (drag?.id !== e.pointerId) return;
  const delta = drag.y - e.clientY;
  if (!drag.moved && Math.abs(delta) < 4) return;
  drag.moved = true;
  open.value = drag.from + delta >= MIN / 2;
  if (open.value) resize(drag.from + delta);
}
function release(e: PointerEvent) {
  if (drag?.id !== e.pointerId) return;
  if (!drag.moved) open.value = !open.value;
  drag = undefined;
}
function key(e: KeyboardEvent) {
  if (e.key === "ArrowUp") open.value ? resize(height.value + STEP) : (open.value = true);
  else if (e.key === "ArrowDown") height.value <= MIN ? (open.value = false) : resize(height.value - STEP);
  else if (e.key === "Enter" || e.key === " ") open.value = !open.value;
  else return;
  e.preventDefault();
}
</script>

<template>
  <div ref="stage" class="triple-stage">
    <div class="streams" :style="{ gridTemplateColumns: `repeat(${roles.length}, minmax(0, 1fr))` }">
      <div v-for="role in roles" :key="role" class="column">
        <div :ref="observe" class="cell" :data-role="role">
          <StreamView :title="ROLE[role]" :feed="streams[role]" :theme="THEME[role]" v-bind="fit(role)"
            @mouse="(e: Pointer) => emit('pointer', role, e)">
            <template v-if="$slots.caption" #title><slot name="caption" :role="role" /></template>
            <circle v-for="(p, i) in points?.[role] ?? []" :key="i" :cx="p.x" :cy="p.y" r="3" :fill="THEME[role]" />
            <slot name="overlay" :role="role" />
          </StreamView>
        </div>
        <div v-if="$slots.under" class="under"><slot name="under" :role="role" /></div>
      </div>
    </div>
    <section v-if="$slots.dock" class="dock">
      <div class="dock-bar">
        <div class="dock-header"><slot name="dock-header" /></div>
        <button type="button" class="grip" :aria-expanded="open" aria-label="Controls"
          :title="open ? 'Drag to resize, click to close' : 'Open controls'"
          @pointerdown="grab" @pointermove="move" @pointerup="release" @pointercancel="release" @keydown="key">
          <UiIcon :name="open ? 'chevron-down' : 'chevron-up'" />
        </button>
        <span></span>
      </div>
      <div v-if="open" class="dock-body" :style="{ blockSize: height + 'px' }"><slot name="dock" /></div>
    </section>
  </div>
</template>

<style scoped>
.triple-stage {
  position: absolute;
  inset: 0;
  display: grid;
  grid-template-rows: minmax(0, 1fr) auto;
}
.streams {
  display: grid;
  /* The pictures keep their size, or what the controls leave them; both stand at the top. */
  grid-template-rows: minmax(0, auto) auto;
  align-content: start;
  grid-auto-flow: column;
  gap: 8px 16px;
  min-block-size: 0;
  padding: 0 16px 8px;
}
.column { display: contents; }
.cell {
  position: relative;
  display: grid;
  place-items: start center;
  align-self: stretch;
  aspect-ratio: 4 / 3;
  min-block-size: 0;
  min-inline-size: 0;
  margin-block-start: max(28px, 1.8em);
}
.under {
  align-self: start;
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 6px;
  min-inline-size: 0;
}
.dock {
  border-block-start: 1px solid var(--border);
  background: var(--bg-panel-alt);
}
.dock-bar {
  display: grid;
  grid-template-columns: 1fr auto 1fr;
  align-items: center;
  gap: 12px;
  block-size: 28px;
  padding-inline: 12px;
}
.dock-header {
  display: flex;
  align-items: center;
  gap: 12px;
  min-inline-size: 0;
  font-variant-numeric: tabular-nums;
}
.grip {
  display: grid;
  place-items: center;
  inline-size: 48px;
  block-size: 20px;
  padding: 0;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--text-muted);
  cursor: ns-resize;
  touch-action: none;
}
.grip:hover { background: var(--tint-2); color: var(--text); }
.grip:focus-visible { outline: 2px solid var(--accent-bright); outline-offset: 1px; }
.dock-body {
  overflow: auto;
  padding: 4px 16px 12px;
}
</style>
