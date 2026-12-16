<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, provide, ref, watch } from 'vue';
import { demoChromeHeight } from '../../../app/src/ui/window-chrome';
import WindowChrome from '../../../app/src/ui/WindowChrome.vue';
import WindowControls from '../../../app/src/ui/WindowControls.vue';
import { fitFloatingWindow, padding, resizeEdges, resizeFloatingWindow, stackingLayer, type Position, type ResizeEdge, type WindowState } from './demo-window-state';
import { demoSceneFrame } from './demo-scene-frame';
import './demo-window-chrome.css';

const props = defineProps<{
  state: WindowState;
  title: string;
  chromeTitle?: string;
  subtitle?: string;
  homeButton?: boolean;
  src?: string;
  activation?: 'initial' | 'obscured';
  frameKey: string;
  managedLayer?: boolean;
  overlayToolbar?: boolean;
  keyWindow?: boolean;
  child?: boolean;
  dockIndex?: number;
}>();

const emit = defineEmits<{
  activate: [];
  focus: [];
  close: [];
  minimized: [];
  'frame-element': [frame: HTMLIFrameElement];
}>();

const frame = ref<HTMLIFrameElement>();
const panel = ref<HTMLElement>();
const viewport = ref<HTMLElement>();
const activationButton = ref<HTMLButtonElement>();
const dockButton = ref<HTMLButtonElement>();
const chromeTarget = ref<HTMLElement>();
const sceneSubtitle = ref<string>();
watch(() => props.frameKey, () => { sceneSubtitle.value = undefined; });
provide(demoSceneFrame, {
  toolbar: chromeTarget,
  setPinned: pinned => { props.state.pinned = pinned; },
  setSubtitle: subtitle => { sceneSubtitle.value = subtitle; },
  close: () => emit('close'),
});
const gesture = ref<'drag' | 'resize'>();
const inline = computed(() => props.state.mode === 'inline');
const floating = computed(() => props.state.mode === 'floating');
const minimized = computed(() => props.state.mode === 'minimized');
const maximized = computed(() => props.state.mode === 'maximized');
const display = computed(() => {
  if (minimized.value || inline.value) return {};
  if (maximized.value) return { inset: padding + 'px' };
  const { left, top, width, height } = props.state.position;
  return { left: left + 'px', top: top + 'px', width: width + 'px', height: height + 'px' };
});

const minimumInlineWidth = 1920;
const viewportSize = ref({ width: 0, height: 0 });
const contentSize = computed(() => {
  const { width, height } = viewportSize.value;
  if (!inline.value || props.state.inspector || !width || !height || width >= minimumInlineWidth) return undefined;
  const scale = width / minimumInlineWidth;
  return { width: minimumInlineWidth + 'px', height: height / scale + 'px', transform: `scale(${scale})` };
});
let observer: ResizeObserver | undefined;

function bindFrame(el: unknown) {
  if (el instanceof HTMLIFrameElement) emit('frame-element', el);
}

let frameDocument: Document | null | undefined;
function focusFrame() {
  if (!props.activation) emit('focus');
}
function unbindFrameDocument() {
  frameDocument?.removeEventListener('pointerdown', focusFrame, true);
  frameDocument?.removeEventListener('focusin', focusFrame, true);
}
function bindFrameDocument() {
  unbindFrameDocument();
  frameDocument = frame.value?.contentDocument;
  frameDocument?.addEventListener('pointerdown', focusFrame, true);
  frameDocument?.addEventListener('focusin', focusFrame, true);
}

function focusFromFrame() {
  if (document.activeElement === frame.value) focusFrame();
}

function focusWindow() {
  panel.value?.focus({ preventScroll: true });
}

function focusActivation() {
  activationButton.value?.focus({ preventScroll: true });
}

function restore() {
  props.state.mode = props.state.restoreMode;
  emit('focus');
  nextTick(focusWindow);
}

function focusDock() {
  dockButton.value?.focus({ preventScroll: true });
}

defineExpose({ focusWindow, focusActivation, focusDock });

function minimize() {
  if (props.state.mode === 'minimized') return;
  props.state.restoreMode = props.state.mode;
  props.state.mode = 'minimized';
  emit('minimized');
}

function maximize() {
  if (props.state.inspector) return;
  if (maximized.value) {
    props.state.mode = props.state.beforeMaximize;
    return;
  }
  props.state.beforeMaximize = inline.value ? 'inline' : 'floating';
  props.state.mode = 'maximized';
}

let pointer: { id: number; x: number; y: number; bounds: Position; detached: boolean; edge?: ResizeEdge } | undefined;
let pointerListeners: AbortController | undefined;

function isChromeControl(event: Event) {
  return event.target instanceof Element && !!event.target.closest(
    'button, input, select, textarea, label, a[href], [contenteditable], [role="button"], [role="slider"], [role="combobox"], [role="radio"], [data-window-control]',
  );
}

function startDrag(event: PointerEvent) {
  if (isChromeControl(event)) return;
  startGesture(event);
}

function startGesture(event: PointerEvent, edge?: ResizeEdge) {
  if (pointer || event.button !== 0 || !panel.value || (edge && !floating.value)) return;
  const { top, left, width, height } = panel.value.getBoundingClientRect();
  pointer = { id: event.pointerId, x: event.clientX, y: event.clientY, bounds: { top, left, width, height }, detached: false, edge };
  gesture.value = edge ? 'resize' : 'drag';
  pointerListeners = new AbortController();
  const options = { signal: pointerListeners.signal };
  window.addEventListener('pointermove', moveGesture, options);
  window.addEventListener('pointerup', releaseGesture, options);
  window.addEventListener('pointercancel', releaseGesture, options);
  window.addEventListener('blur', stopGesture, options);
  window.addEventListener('resize', stopGesture, options);
  if (edge) {
    panel.value.setPointerCapture(event.pointerId);
    window.addEventListener('lostpointercapture', releaseGesture, options);
  }
}

function moveGesture(event: PointerEvent) {
  if (!pointer || event.pointerId !== pointer.id) return;
  const dx = event.clientX - pointer.x;
  const dy = event.clientY - pointer.y;
  if (pointer.edge) {
    const current = props.state.position;
    const start = { ...pointer.bounds };
    // The renderer can update row height during an east/west resize. Keep
    // that axis at its latest value while continuing the horizontal gesture.
    if (pointer.edge === 'e' || pointer.edge === 'w') {
      start.top = current.top;
      start.height = current.height;
    }
    props.state.position = resizeFloatingWindow(start, pointer.edge, dx, dy, props.state.inspector);
    return;
  }
  if (!pointer.detached && Math.hypot(dx, dy) < 4) return;
  const size = pointer.detached ? props.state.position : pointer.bounds;
  props.state.position = fitFloatingWindow({
    width: size.width,
    height: size.height,
    left: pointer.bounds.left + dx,
    top: pointer.bounds.top + dy,
  }, props.state.inspector);
  props.state.mode = 'floating';
  pointer.detached = true;
}

function releaseGesture(event: PointerEvent) {
  if (event.pointerId === pointer?.id) stopGesture();
}

function stopGesture() {
  pointerListeners?.abort();
  pointerListeners = undefined;
  if (pointer && panel.value?.hasPointerCapture(pointer.id)) panel.value.releasePointerCapture(pointer.id);
  pointer = undefined;
  gesture.value = undefined;
}

onMounted(() => {
  window.addEventListener('blur', focusFromFrame);
  observer = new ResizeObserver(([entry]) => {
    const { width, height } = entry.contentRect;
    viewportSize.value = { width, height };
  });
  if (viewport.value) observer.observe(viewport.value);
});
onBeforeUnmount(() => {
  stopGesture();
  observer?.disconnect();
  window.removeEventListener('blur', focusFromFrame);
  unbindFrameDocument();
});
</script>

<template>
  <div v-show="!minimized" ref="panel" class="demo-frame"
    :class="{ inline, child, 'is-key-window': keyWindow, dragging: gesture === 'drag', resizing: gesture === 'resize',
      inspector: !!state.inspector,
      'overlay-toolbar': (!inline || state.inspector) && (overlayToolbar ?? (!child && !$slots.default)) }"
    :style="[display, { zIndex: inline && !managedLayer && !state.pinned ? 2 : 100 + stackingLayer(state) }]"
    role="group" :aria-label="title" tabindex="-1" @pointerdown="!activation && $emit('focus')"
    @focusin="!activation && $emit('focus')">
    <div class="frame-body" :inert="!!activation">
      <WindowChrome :title="chromeTitle ?? title" :subtitle="sceneSubtitle ?? subtitle" :home-button="homeButton"
        class="demo-title" :style="{ height: demoChromeHeight + 'px' }"
        @back-to-home="$emit('close')" @pointerdown="startDrag"
        @dblclick="!isChromeControl($event) && maximize()">
        <template #leading>
          <WindowControls :title="title" :maximized="maximized" :maximize-disabled="!!state.inspector"
            @close="$emit('close')" @minimize="minimize" @maximize="maximize" />
        </template>
        <slot name="chrome" />
        <div v-if="$slots.default" ref="chromeTarget" class="scene-chrome-target"></div>
      </WindowChrome>
      <div ref="viewport" class="demo-viewport">
        <div v-if="$slots.default" :key="frameKey" class="demo-content demo-scene" :style="contentSize"><slot /></div>
        <iframe v-else :key="frameKey" :ref="el => { frame = el as HTMLIFrameElement; bindFrame(el); }"
          class="demo-content" :style="contentSize" :src="src" :title="title" loading="lazy" @load="bindFrameDocument" />
      </div>
    </div>
    <template v-if="floating">
      <div v-for="edge in resizeEdges" :key="edge" class="resize-handle" :data-resize="edge" aria-hidden="true"
        @pointerdown.prevent="startGesture($event, edge)" />
    </template>
    <button v-if="activation" ref="activationButton" type="button" class="activate" :class="activation"
      :aria-label="'Click to interact with ' + title" @click="$emit('activate')">
      <span>click to interact</span>
    </button>
  </div>
  <button v-if="minimized" ref="dockButton" type="button" class="dock-tab" :class="{ child }"
    :style="{ bottom: (12 + 38 * Math.max(0, dockIndex ?? 0)) + 'px' }"
    @click="restore">Restore {{ title }}</button>
</template>

<style scoped>
.demo-frame {
  --bg-app: #222;
  position: fixed;
  box-sizing: border-box;
  container-type: inline-size;
  min-height: 0;
  overflow: hidden;
}
.demo-frame:focus { outline: none; }
.demo-frame.inline {
  position: absolute;
  inset: 0;
}
.frame-body { display: flex; flex-direction: column; width: 100%; height: 100%; }
.demo-title {
  cursor: grab;
  touch-action: none;
}
.demo-frame.overlay-toolbar .demo-title {
  position: absolute;
  z-index: 1;
  top: 0;
  left: 0;
  width: clamp(112px, calc(100% - 296px), 100%);
}
@container (max-width: 410px) {
  .demo-frame.overlay-toolbar:not(.inspector) .demo-title { position: relative; width: 100%; }
}
.demo-frame.inspector.overlay-toolbar .demo-title {
  position: absolute;
  width: calc(100% - 48px);
}
.demo-title { flex: none; }
.scene-chrome-target:empty { display: none; }
.demo-title:active { cursor: grabbing; }
:global(body:has(.demo-frame:is(.dragging, .resizing)) .demo-content) { pointer-events: none; }
.demo-viewport { flex: 1; min-height: 0; overflow: clip; }
.demo-content { display: block; width: 100%; height: 100%; border: 0; transform-origin: top left; }
.demo-scene { display: flex; flex-direction: column; overflow: auto; }
.resize-handle { position: absolute; z-index: 2; touch-action: none; }
.resize-handle:is([data-resize="n"], [data-resize="s"]) { left: 12px; right: 12px; height: 5px; cursor: ns-resize; }
.resize-handle:is([data-resize="e"], [data-resize="w"]) { top: 12px; bottom: 12px; width: 5px; cursor: ew-resize; }
.resize-handle:is([data-resize="ne"], [data-resize="se"], [data-resize="sw"], [data-resize="nw"]) { width: 12px; height: 12px; }
.resize-handle:is([data-resize="n"], [data-resize="ne"], [data-resize="nw"]) { top: 0; }
.resize-handle:is([data-resize="s"], [data-resize="se"], [data-resize="sw"]) { bottom: 0; }
.resize-handle:is([data-resize="e"], [data-resize="ne"], [data-resize="se"]) { right: 0; }
.resize-handle:is([data-resize="w"], [data-resize="nw"], [data-resize="sw"]) { left: 0; }
.resize-handle:is([data-resize="ne"], [data-resize="sw"]) { cursor: nesw-resize; }
.resize-handle:is([data-resize="nw"], [data-resize="se"]) { cursor: nwse-resize; }
.activate {
  position: absolute;
  z-index: 2;
  inset: 0;
  width: 100%;
  border: 0;
  display: grid;
  place-items: center;
  cursor: pointer;
}
.activate.initial:not(:focus-visible) span { visibility: hidden; }
.dock-tab {
  position: fixed;
  z-index: 100000000;
  left: 12px;
  cursor: pointer;
}
.dock-tab.child { left: auto; right: 12px; }
</style>
