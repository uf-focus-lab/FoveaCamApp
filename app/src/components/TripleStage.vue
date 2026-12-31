<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref } from "vue";
import type { Point2d } from "core/Geometry";
import { ROLE, THEME } from "@lib/camera-config";
import type { FrameFeed } from "@lib/orchestrator/client";
import StreamView from "./StreamView.vue";
import Drawer from "./Drawer.vue";
import "@src/layouts/camera-row.css";

type Role = "L" | "C" | "R";
type Pointer = { x: number; y: number; width: number; height: number; buttons: number } | null;

const props = defineProps<{
  /** Streams in stage order; a role without a key is not drawn. */
  streams: Partial<Record<Role, FrameFeed | null | undefined>>;
  /** Marker points per role, in stream pixels. */
  points?: Partial<Record<Role, readonly Point2d[] | undefined>>;
  /** Remembers under this name whether the drawer is open. */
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

const drawer = ref(0);
</script>

<template>
  <div class="triple-stage" :class="{ docked: $slots.dock }" :style="{ '--drawer': drawer + 'px' }">
    <div class="camera-row streams" :style="{ gridTemplateColumns: `repeat(${roles.length}, var(--tile))` }">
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
    <Drawer v-if="$slots.dock" v-model="drawer" :remember="`triple-stage:${dockKey}`"><slot name="dock" /></Drawer>
  </div>
</template>

<style scoped>
.triple-stage {
  position: absolute;
  inset: 0;
  display: grid;
  grid-template-rows: minmax(0, 1fr);
}
.streams {
  --foot: 0px;
  --pad-column: calc(2 * var(--sp-8) + var(--h-caption) + var(--sp-4) + var(--under, 0px) + var(--foot) - var(--drawer));
  --picture-column: var(--pad-column);
  --beneath: .66;
  display: grid;
  /* The pictures keep their size, or what the controls leave them; both stand at the top. */
  grid-template-rows: calc(var(--h-caption) + var(--sp-4)) minmax(0, auto) auto;
  align-content: start;
  align-items: normal;
  grid-auto-flow: column;
  gap: var(--sp-4) var(--sp-8);
  min-block-size: 0;
  padding: 0 var(--sp-8) calc(var(--sp-8) + var(--foot));
}
.docked .streams { --foot: max(var(--h-caption), var(--drawer)); } /* the drawer, or its handle */
.column { display: contents; }
.column > .cell { grid-row: 2; }
.column > .under { grid-row: 3; }
.cell {
  position: relative;
  display: grid;
  place-items: start center;
  place-self: stretch;
  aspect-ratio: 4 / 3;
  min-block-size: 0;
  min-inline-size: 0;
}
.under {
  --row-max: none;
  align-self: start;
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: var(--sp-2);
  min-inline-size: 0;
}
/* The rail of a pad is the gap to its picture. */
.under:has(> .pad-frame:first-child) { margin-block-start: calc(-1 * var(--sp-4)); }
</style>
