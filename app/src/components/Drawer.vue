<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import DrawerHandle from "./DrawerHandle.vue";

const props = defineProps<{
  modelValue?: number;
  toggle?: boolean;
  label?: string;
  /** Remembers under this name whether it is open. */
  remember?: string;
}>();
const emit = defineEmits<{
  (e: "update:modelValue", value: number): void;
}>();

const collapseHeight = 50;
const viewportHeight = ref(window.innerHeight);
/** What a stage of smallest pictures needs, with the title bar. */
const STAGE_MIN = 372;
/** As dragged; until then a drawer is as high as its content, up to 40 % of the window and what the stage can give. */
const dragged = ref<number>();
const drawer = ref<HTMLDivElement | null>(null);
const expanded = ref(remembered() ?? !!props.toggle);
watch(expanded, (open) => { if (props.remember) localStorage.setItem(props.remember, JSON.stringify({ open })); });
function remembered(): boolean | undefined {
  try {
    return props.remember ? JSON.parse(localStorage.getItem(props.remember) ?? "null")?.open : undefined;
  } catch {
    return undefined;
  }
}
const maxHeight = computed(() =>
  Math.min(dragged.value ?? Math.max(collapseHeight, Math.min(viewportHeight.value * 0.4, viewportHeight.value - STAGE_MIN)), Math.max(0, viewportHeight.value - 80)),
);
let publishedHeight = 0;
let observer: ResizeObserver | undefined;

function updateViewportHeight() {
  viewportHeight.value = window.innerHeight;
}

function reportHeight() {
  const height = drawer.value?.getBoundingClientRect().height ?? 0;
  if (height === publishedHeight && props.modelValue === height) return;
  publishedHeight = height;
  emit("update:modelValue", height);
}

function toggleDrawer(e: KeyboardEvent) {
  if (e.key === "`" && e.ctrlKey) {
    e.preventDefault();
    expanded.value = !expanded.value;
  }
}

onMounted(() => {
  window.addEventListener("keydown", toggleDrawer);
  window.addEventListener("resize", updateViewportHeight);
  observer = new ResizeObserver(reportHeight);
  if (drawer.value) observer.observe(drawer.value);
  reportHeight();
});
onUnmounted(() => {
  window.removeEventListener("keydown", toggleDrawer);
  window.removeEventListener("resize", updateViewportHeight);
  observer?.disconnect();
  stopDrag();
});

let drag: { startY: number; lastY: number } | undefined;
let didDrag = false;

function resize(e: MouseEvent) {
  if (!drag || !(e.buttons & 1)) {
    stopDrag();
    return;
  }
  if (!didDrag && Math.abs(e.clientY - drag.startY) <= 5) return;

  const deltaY = e.clientY - drag.lastY;
  drag.lastY = e.clientY;
  if (deltaY === 0) return;
  didDrag = true;

  // Start from the visible edge, even when content or the viewport caps it.
  const height = (drawer.value?.getBoundingClientRect().height ?? 0) - deltaY;
  if (deltaY > 0 && height < collapseHeight) {
    expanded.value = false;
    stopDrag();
    return;
  }
  dragged.value = Math.max(collapseHeight, height);
}

function stopDrag() {
  drag = undefined;
  window.removeEventListener("mousemove", resize);
  window.removeEventListener("mouseup", stopDrag);
  window.removeEventListener("blur", stopDrag);
}

function startDrag(e: MouseEvent) {
  didDrag = false;
  if (!expanded.value) return;
  drag = { startY: e.clientY, lastY: e.clientY };
  window.addEventListener("mousemove", resize);
  window.addEventListener("mouseup", stopDrag);
  window.addEventListener("blur", stopDrag);
}

function activate(e: MouseEvent) {
  if (!didDrag || e.detail === 0) expanded.value = !expanded.value;
}
</script>

<template>
  <div class="drawer" ref="drawer" :style="{ maxHeight: `${maxHeight}px` }">
    <DrawerHandle
      class="drawer-button"
      :open="expanded"
      :aria-label="`${expanded ? 'Hide' : 'Show'} ${label || 'controls'}`"
      :title="expanded ? 'Drag to resize or click to close' : 'Open controls (Ctrl + `)'"
      @mousedown.left="startDrag"
      @click="activate"
    />
    <div v-if="expanded" class="drawer-scroll">
      <div class="drawer-content ui-controls native-controls">
        <slot></slot>
      </div>
    </div>
  </div>
</template>

<style scoped>
.drawer {
  position: fixed;
  inset: auto 0 0;
  z-index: 12; /* over the empty text and the camera faults of the pictures */
  display: flex;
  flex-direction: column;
  --surface: var(--bg-chrome);
  background: var(--surface);
}
.drawer-button.grab-area { position: static; flex: none; transform: none; }
.drawer-scroll { min-block-size: 0; overflow: auto; }
/* Columns side by side from the left, a line between them. `drawer-fill` takes a row of its own. */
.drawer-content {
  /* Every row of every column on one pitch. */
  --panel-head: var(--h-control);
  --readout-row: var(--h-control);
  display: flex;
  flex-wrap: wrap;
}
.drawer-content > :deep(*) { flex: 1 1 calc(var(--w-slider-min) + 2 * var(--sp-8)); min-inline-size: 0; max-inline-size: calc(var(--w-slider) + 2 * var(--sp-8)); }
.drawer-content > :deep(.drawer-fill) { flex-basis: 100%; max-inline-size: none; }
.drawer-content > :deep(* + *) { border-inline-start: 1px solid var(--border); }
</style>
