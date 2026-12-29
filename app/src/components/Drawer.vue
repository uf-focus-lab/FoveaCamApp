<script setup lang="ts">
import { FontAwesomeIcon as Icon } from "@fortawesome/vue-fontawesome";
import { faGripLines, faChevronUp } from "@fortawesome/free-solid-svg-icons";
import { computed, onMounted, onUnmounted, ref, watch } from "vue";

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
    <button
      type="button"
      class="drawer-button"
      :class="expanded ? 'grab-area' : 'edge-button'"
      :aria-expanded="expanded"
      :aria-label="`${expanded ? 'Hide' : 'Show'} ${label || 'controls'}`"
      :title="expanded ? 'Drag to resize or click to close' : 'Open controls (Ctrl + `)'"
      @mousedown.left="startDrag"
      @click="activate"
    >
      <Icon :icon="expanded ? faGripLines : faChevronUp" />
    </button>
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

.drawer-button {
  position: absolute;
  bottom: 100%;
  left: 50%;
  transform: translateX(-50%);
  display: grid;
  place-items: center;
  padding: 0;
  border: 0;
  color: var(--text);
  font: inherit;
  font-size: 0.8em;

  &:focus-visible {
    z-index: 1;
    outline: 2px solid var(--accent-bright);
    outline-offset: -2px;
  }
}

.edge-button {
  cursor: pointer;
  min-width: 3em;
  min-height: 2em;
  border-radius: 0.5em 0.5em 0 0;
  background: color-mix(in srgb, var(--bg-chrome) 40%, transparent);

  &:hover,
  &:focus-visible {
    background: var(--bg-chrome);
  }
}

.grab-area {
  cursor: ns-resize;
  width: 100%;
  height: 1em;
  background: var(--bg-app);
  border-block: 0.5px solid var(--tint-8);
  user-select: none;

  &:hover,
  &:focus-visible {
    background: var(--bg-chrome);
  }
}
</style>
