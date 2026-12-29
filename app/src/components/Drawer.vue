<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import DrawerHandle from "./DrawerHandle.vue";

const props = defineProps<{
  modelValue?: number;
  toggle?: boolean;
  label?: string;
}>();
const emit = defineEmits<{
  (e: "update:modelValue", value: number): void;
}>();

const collapseHeight = 50;
const viewportHeight = ref(window.innerHeight);
const requestedHeight = ref(Math.max(collapseHeight, props.modelValue || viewportHeight.value / 3));
const drawer = ref<HTMLDivElement | null>(null);
const expanded = ref(!!props.toggle);
const maxHeight = computed(() =>
  Math.min(requestedHeight.value, Math.max(0, viewportHeight.value - 80)),
);
let publishedHeight = 0;
let observer: ResizeObserver | undefined;

watch(
  () => props.modelValue,
  (value) => {
    // The v-model also reports the visible height to the surrounding view.
    if (value && value !== publishedHeight) requestedHeight.value = Math.max(collapseHeight, value);
  },
);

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
  requestedHeight.value = Math.max(collapseHeight, height);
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
      <div class="drawer-content">
        <slot></slot>
      </div>
    </div>
  </div>
</template>

<style scoped lang="scss">
.drawer {
  position: fixed;
  inset: auto 0 0;
  z-index: 12; // over the empty text and the camera faults of the pictures
  background: var(--bg-chrome);
}

.drawer-scroll {
  max-height: inherit;
  overflow: auto;
}

.drawer-content {
  // Keep the slot in normal flow and contain its vertical margins.
  display: flow-root;
  padding-bottom: 10px;
}
</style>
