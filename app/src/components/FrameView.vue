<script setup lang="ts">
import type { Mat } from "core/Vision";
import type { Point, Size } from "core/Geometry";
import { computed, inject, nextTick, onBeforeUnmount, ref, shallowRef, StyleValue, useTemplateRef, watch } from "vue";
import { FontAwesomeIcon as Icon } from "@fortawesome/vue-fontawesome";
import { faEllipsis, faExpand, faTriangleExclamation, faUpRightFromSquare } from "@fortawesome/free-solid-svg-icons";

import ElementSize from "@lib/element-size";
import { NoCheck } from "@lib/util/vue";
import { pointerObscured } from "@lib/pointer-obscured";
import { frameLatest } from "@src/composables/liveInput";
import { snapshotPreviewFrame, type PreviewCaptureFrame } from "@lib/capture-preview";
import { titleWhileCut } from "@src/ui/cut-title";
import { captureFeed } from "@lib/surface/capture";
import { surface, type FrameFeed } from "@lib/surface/client";
import { extentOf, type Stages } from "@lib/surface/stages";
import { pagePicture } from "@lib/surface/page-picture";
import { containRect, framePoint } from "@lib/surface/coordinates";
import TileMenu from "./TileMenu.vue";
import { CAMERA_READOUT, cameraOf } from "./tile-menu";
import { windowId } from "@lib/url-state";
import {
  paneFromDescriptor,
  serializeDragPayload,
  serializePane,
  type PaneDescriptor,
} from "@lib/projection/descriptor";
import { effectAllowedFor, PANE_MIME } from "@lib/projection/dnd";

const props = defineProps({
  title: {
    type: String,
    required: false,
    default: "",
  },
  /** What the menu calls the tile, where its title says something else. */
  name: {
    type: String,
    default: undefined,
  },
  footnote: {
    type: String,
    required: false,
    default: null,
  },
  /** A live stream, which the window's frame surface reads by itself. */
  feed: {
    type: NoCheck<FrameFeed | null>(),
    default: null,
  },
  /** A picture this page has, used without a `feed`. */
  mat: {
    type: NoCheck<Mat | null>(),
    required: false,
    default: null,
  },
  /** The second picture of a mix, from the same place as the first. */
  other: {
    type: NoCheck<FrameFeed | Mat | null>(),
    default: null,
  },
  /** Display-only processing, on the GPU. */
  stages: {
    type: NoCheck<Stages>(),
    default: () => ({}),
  },
  /** Seconds a live stream has been without a new frame, once that is long. */
  stalled: {
    type: NoCheck<number | null>(),
    default: null,
  },
  fullscreen: {
    type: Boolean,
    default: true,
  },
  /** Lines of the tile's menu, by name; `false`: a tile without a menu. */
  /** The caption shows the exposure and gain in force; not where the page has them beside the picture. */
  values: {
    type: Boolean,
    default: true,
  },
  info: {
    type: NoCheck<false | Record<string, string>>(),
    default: () => ({}),
  },
  /** The picture takes a drag: what one does. */
  drags: {
    type: String,
    default: undefined,
  },
  /** Tooltips of info lines, by name. */
  infoHints: {
    type: NoCheck<Record<string, string>>(),
    default: () => ({}),
  },
  invert: {
    type: Boolean,
    default: false,
  },
  flush: {
    type: Boolean,
    default: false,
  },
  theme: {
    type: String,
    required: false,
    default: "gray",
  },
  width: {
    type: String,
    required: false,
    default: null,
  },
  height: {
    type: String,
    required: false,
    default: null,
  },
  // Projectable source for the DEDICATED project-to-window button:
  // a `{kind:"frame",…}` or
  // `{kind:"pipe",…}` pane descriptor. When set, a SECOND title-bar icon
  // appears next to the element-fullscreen one — click opens a projection
  // window seeded with this pane; in an app window the same icon is the drag
  // handle (drag → carries the descriptor over the custom MIME). null = the
  // feed isn't addressable, so only the fullscreen icon shows.
  projection: {
    type: NoCheck<PaneDescriptor | null>(),
    required: false,
    default: null,
  },
});

const emit = defineEmits<{
  (
    e: "update:modelValue",
    event: (Point & Size & { buttons: number }) | null,
  ): void;
  (e: "mouse", event: (Point & Size & { buttons: number }) | null): void;
}>();

const container = useTemplateRef<HTMLDivElement>("container");
const canvas = useTemplateRef<HTMLCanvasElement>("canvas");

// Element fullscreen and projection use separate controls.
function expand(): void {
  container.value?.requestFullscreen();
}

/** The open menu, and the button that opened it. */
type OpenMenu = { id: number; button?: HTMLElement };
let menus = 0;
const menu = shallowRef<OpenMenu | null>(null);
const serial = computed(() => cameraOf(props.feed?.source));
const cameraReadout = inject(CAMERA_READOUT, null);
const menuActions = ref<{ icon: string; label: string; run(): void }[]>([]);
function openMenu(button?: HTMLElement) {
  const full = !!container.value && document.fullscreenElement === container.value;
  menuActions.value = [
    ...(props.projection ? [{ icon: "monitor", label: "Project to window", run: project }] : []),
    ...(full ? [{ icon: "shrink", label: "Leave fullscreen", run: () => void document.exitFullscreen() }]
      : props.fullscreen ? [{ icon: "expand", label: "Fullscreen", run: expand }] : []),
  ];
  menu.value = { id: ++menus, button };
}
function contextMenu(e: MouseEvent) {
  if (props.info === false || e.defaultPrevented) return;
  e.preventDefault();
  if (drag.value) return;
  // While the button is down the browser takes its release for a press outside, and closes what is open.
  if (e.buttons) window.addEventListener("mouseup", () => openMenu(), { once: true });
  else openMenu();
}
async function menuClosed(closed: OpenMenu) {
  if (menu.value !== closed) return; // another one opened
  menu.value = null;
  await nextTick();
  if (document.activeElement === document.body) closed.button?.focus({ preventScroll: true });
}

// Origin of a projection drag from THIS window: only a projection window is a
// "move" source; every other host (app windows, welcome previews) has a rigid
// layout, so its drags advertise copy-only.
const dragOrigin: "app" | "projection" =
  typeof location !== "undefined" && location.pathname.endsWith("projection.html")
    ? "projection"
    : "app";

// Dedicated project-to-window button: open a NEW projection window seeded with
// this pane (the click path — "opens a new projection window as today").
function project(): void {
  if (!props.projection) return;
  window.foveaBridge.openProjectionWindow(
    serializePane(paneFromDescriptor(props.projection)),
  );
}

// The same icon is a DnD source (in app windows it is the ONLY drag handle —
// canvas drags are steering gestures and must not be hijacked). Carries the
// pane descriptor under the custom MIME so a drop lands it in a projection
// window's split tree.
function onProjectDragStart(e: DragEvent): void {
  if (!props.projection || !e.dataTransfer) return;
  const pane = paneFromDescriptor(props.projection);
  e.dataTransfer.setData(
    PANE_MIME,
    serializeDragPayload({ pane, srcWindowId: windowId(), origin: dragOrigin }),
  );
  e.dataTransfer.effectAllowed = effectAllowedFor(dragOrigin);
}
const size = new ElementSize(container);

const isFeed = (picture: FrameFeed | Mat | null): picture is FrameFeed => !!picture && "ring" in picture;
const first = pagePicture(() => (props.feed ? null : props.mat));
const second = pagePicture(() => (isFeed(props.other) ? null : props.other));
const sizeOf = ({ shape: [height, width] }: FrameFeed) => ({ width, height });

/** What is on screen: the surface's pictures, and the size of the part shown. */
const shown = computed(() => {
  const { stages, other } = props;
  const picture = props.feed ?? first.value;
  const joined = stages.mix ? (isFeed(other) ? other : second.value) : null;
  if (!picture || (stages.mix && !joined)) return null;
  const { width, height } = stages.crop ?? extentOf(sizeOf(picture), joined && sizeOf(joined), stages);
  if (!(width > 0 && height > 0)) return null;
  return { source: picture.ring, other: joined?.ring ?? null, width, height };
});
/** The frame's size; the coordinates of overlays and pointer events. */
const image = computed<Size | null>((previous) => {
  if (!shown.value) return null;
  const { width, height } = shown.value;
  return previous?.width === width && previous.height === height ? previous : { width, height };
});

const canvasStyle = computed(() => {
  const fit = image.value && containRect(size, image.value);
  return fit ? { width: `${fit.width}px`, height: `${fit.height}px` } : {};
});

const displayStages = computed<Stages>(() => ({
  ...props.stages,
  invert: props.invert !== !!props.stages.invert,
}));

const undrawn = ref<string | null>(null);
/** Why the picture on screen is not live, in the header's reserved slot. */
const trouble = computed(() => {
  const why = surface.fault.value ?? undrawn.value;
  if (why) return { text: "", title: `Not drawn: ${why}` };
  if (props.stalled === null) return null;
  return { text: `${Math.min(999, Math.floor(props.stalled))} s`, title: "No new frame" };
});

watch(canvas, (element, _, onCleanup) => {
  undrawn.value = null;
  if (!element) return;
  const view = surface.attach(element, (error) => (undrawn.value = error));
  // As text: equal stages in a new object are no change, and plain data crosses to the worker.
  const wanted = () => shown.value && JSON.stringify([shown.value.source, shown.value.other, displayStages.value]);
  const stop = watch(wanted, (on) => {
    if (on) view.show(...(JSON.parse(on) as [number, number | null, Stages]));
  }, { immediate: true });
  // Device pixels, so the picture stays sharp at any scale factor and on any display.
  const observer = new ResizeObserver(([entry]) => {
    const [box] = entry!.devicePixelContentBoxSize;
    if (box) view.size(box.inlineSize, box.blockSize);
  });
  observer.observe(element, { box: "device-pixel-content-box" });
  onCleanup(() => {
    stop();
    observer.disconnect();
    view.detach();
  });
});

/** A copy of the live frame on screen, before any stage. */
async function snapshotDisplayedFrame(): Promise<PreviewCaptureFrame | null> {
  const frame = await captureFeed(props.feed);
  return frame?.channels === 4 ? snapshotPreviewFrame(frame) : null;
}

defineExpose({ snapshotDisplayedFrame, openMenu: () => openMenu() });

const style = computed<StyleValue>(() => {
  const ret: StyleValue = {
    marginTop: props.flush ? 0 : "var(--h-caption)",
    fontSize: `min(1.2em, ${size.width / 20}px)`,
    "--theme": props.theme,
  };
  if (props.footnote !== null) ret.marginBottom = "var(--h-caption)";
  if (props.width !== null || props.height !== null) {
    if (props.width !== null && props.height !== null) {
      ret.width = props.width;
      ret.height = props.height;
    } else if (image.value !== null) {
      const { width, height } = image.value;
      if (props.height !== null) {
        ret.height = props.height;
        ret.width = (size.height * width) / height + "px";
      } else {
        ret.width = props.width;
        ret.height = (size.width * height) / width + "px";
      }
    }
  }
  return ret;
});

const viewBox = computed(() => {
  if (!image.value) return `0 0 100 100`;
  return `0 0 ${image.value.width} ${image.value.height}`;
});

function translatePos(
  e: MouseEvent | PointerEvent,
): Point & Size & { buttons: number } {
  const { width, height } = image.value ?? { width: 0, height: 0 };
  const rect = canvas.value?.getBoundingClientRect();
  const point = rect ? framePoint({ x: e.clientX, y: e.clientY }, rect, { width, height }) : { x: width / 2, y: height / 2 };
  return { ...point, width, height, buttons: e.buttons };
}

const drag = ref(false);
type FramePointer = Point & Size & { buttons: number };
const steer = frameLatest((point: FramePointer) => emit("update:modelValue", point));
const hover = frameLatest((point: FramePointer | null) => emit("mouse", point));
function trackUntilRelease(e: MouseEvent) {
  if (!(e.buttons & 1)) return untrack();
  // Obscuration gate: a drag that wanders
  // over an overlaying element (the drawer) must stop STEERING while covered —
  // skip the emit, do NOT end the drag (mouseup above still ends it globally,
  // so releasing over the drawer never wedges the drag state). Steering
  // resumes the moment the pointer re-emerges. Off-edge drags (outside the
  // container box) are NOT obscured — the clamped-steer gesture keeps working.
  if (pointerObscured(container.value, e)) return;
  steer.push(translatePos(e));
}

function untrack() {
  drag.value = false;
  window.removeEventListener("mousemove", trackUntilRelease);
  window.removeEventListener("mouseup", trackUntilRelease);
  window.removeEventListener("blur", untrack);
  steer.flush();
  emit("update:modelValue", null);
}

function track(e: MouseEvent) {
  drag.value = true;
  window.addEventListener("mousemove", trackUntilRelease);
  window.addEventListener("mouseup", trackUntilRelease);
  window.addEventListener("blur", untrack);
  trackUntilRelease(e);
}
onBeforeUnmount(() => { if (drag.value) untrack(); });

// Hover/cursor ('mouse') emits, obscuration-gated: while a foreign element
// tops the pointer inside our box, the
// cursor handler must read "not over the frame" — emit null (the mouseleave
// shape), never a translated position through the drawer.
const pointerAt = (e: MouseEvent) => pointerObscured(container.value, e) ? null : translatePos(e);
/** Presses, releases and boundary crossings are never coalesced away. */
function mouseEdge(point: FramePointer | null) {
  hover.flush();
  emit("mouse", point);
}
</script>

<template>
  <div
    class="container frame-view"
    :class="{ 'no-frame': !image, 'menu-open': menu }"
    :style="style"
    ref="container"
    @contextmenu="contextMenu"
  >
    <div class="title" v-if="title !== null || !!$slots.title">
      <slot name="lead"></slot>
      <span class="title-text" :title="serial ? `Camera ${serial}` : undefined" @pointerenter="serial || titleWhileCut($event)">{{ title }}</span>
      <div class="title-slot">
        <slot name="title"></slot>
      </div>
      <component :is="cameraReadout" v-if="cameraReadout && values && serial && info !== false" class="values" :serial="serial"
        @click.stop="openMenu($event.currentTarget as HTMLElement)" />
      <span class="trouble" :class="{ on: trouble }" :title="trouble?.title">
        <Icon :icon="faTriangleExclamation" /> {{ trouble?.text }}
      </span>
      <button
        v-if="info !== false"
        class="titlebar-icon menu"
        title="Info and controls (right-click)"
        aria-haspopup="dialog"
        :aria-expanded="!!menu"
        @click.stop="openMenu($event.currentTarget as HTMLElement)"
      >
        <Icon :icon="faEllipsis" />
      </button>
      <!-- The project-to-window icon also serves as the projection drag handle. -->
      <button
        v-if="projection"
        class="titlebar-icon project"
        :draggable="true"
        title="Project to window (drag to a projection window)"
        @click="project"
        @dragstart="onProjectDragStart"
      >
        <Icon :icon="faUpRightFromSquare" />
      </button>
      <button
        v-if="fullscreen"
        class="titlebar-icon fullscreen"
        title="Toggle fullscreen"
        @click.stop="expand"
      >
        <Icon :icon="faExpand" />
      </button>
    </div>
    <div class="footnote" v-if="footnote !== null">
      {{ footnote }}
    </div>
    <slot name="suffix"></slot>
    <span v-if="trouble && title === null && !$slots.title" class="trouble on corner" :title="trouble.title">
      <Icon :icon="faTriangleExclamation" /> {{ trouble.text }}
    </span>
    <template v-if="image">
      <canvas
        ref="canvas"
        :key="surface.generation.value"
        class="centered"
        :class="{ drags }"
        :title="drags"
        :style="canvasStyle"
        @mousedown="(e) => [track(e), mouseEdge(pointerAt(e))]"
        @mousemove="(e) => hover.push(pointerAt(e))"
        @mouseleave="mouseEdge(null)"
        @mouseenter="(e) => mouseEdge(pointerAt(e))"
        @mouseup="(e) => mouseEdge(pointerAt(e))"
      ></canvas>
      <svg
        :viewBox="viewBox"
        class="annotations centered"
        :style="canvasStyle"
      >
        <slot></slot>
      </svg>
    </template>
    <slot v-else name="empty">
      <div class="no-frame-text">No Frame</div>
    </slot>
    <Teleport v-if="menu && info && container" to="body">
      <TileMenu :key="menu.id" :tile="container" :title="name ?? title" :info="info" :hints="infoHints" :serial="serial"
        :actions="menuActions" @close="menuClosed(menu)">
        <slot name="menu"></slot>
      </TileMenu>
    </Teleport>
  </div>
</template>

<style scoped lang="scss">
.drags { cursor: crosshair; }
.container {
  position: relative;
  background: var(--bg-panel-alt);
  overflow: visible;
  outline: 2px solid var(--theme, gray);

  .title {
    container: caption / inline-size;
    position: absolute;
    // As wide as the column of a picture narrower than it.
    inset-inline: calc(var(--title-outset, 0px) * -1);
    bottom: 100%;
    height: var(--h-caption);
    line-height: var(--h-caption);
    font-size: var(--fs-body);
    text-align: left;
    color: var(--text-muted);
    user-select: none;
    display: flex;
    align-items: center;
    gap: var(--sp-4);
    white-space: nowrap;

    // What gives way, each only once the one before it is gone: the values in force (CameraReadout), Fullscreen,
    // the name, the status beside it.
    .title-text {
      flex: 0 1 auto;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .title-slot {
      flex: 1 .001 auto;
      display: flex;
      align-items: center;
      min-width: 0;
      overflow: hidden;
      justify-content: flex-start;
    }

    .trouble {
      flex: none;
      &:not(.on) { display: none; }
    }

    :deep(button:focus-visible) { opacity: 1; outline: 2px solid var(--accent-bright); outline-offset: -2px; }

    .titlebar-icon {
      background: none;
      border: none;
      color: inherit;
      cursor: pointer;
      flex: none;
      inline-size: var(--h-caption);
      block-size: var(--h-caption);
      padding: 0;
      opacity: 0.8;
      &:hover {
        opacity: 1;
      }
      // The project icon is a drag handle in app windows — hint it (canvas
      // drags stay steering gestures; only this icon initiates a pane drag).
      &.project {
        cursor: grab;
      }
      &.project:active {
        cursor: grabbing;
      }
      // Leaves whole, as the values do: in less than its own width the icon wraps out of sight.
      &.fullscreen {
        flex: 0 1000000 auto;
        min-inline-size: 0;
        overflow: hidden;
        display: flex;
        flex-wrap: wrap;
        place-content: start center;
        align-items: center;
        &::before { content: ""; block-size: 100%; }
        svg { flex: none; }
      }
    }
  }

  .trouble {
    visibility: hidden;
    color: var(--warn);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
    &.on {
      visibility: visible;
    }
    &.corner {
      position: absolute;
      top: var(--sp-4);
      right: var(--sp-4);
      z-index: 11;
    }
  }

  .footnote {
    position: absolute;
    left: 0;
    right: 0;
    top: 100%;
    height: var(--h-caption);
    line-height: var(--h-caption);
    font-size: var(--fs-label);
    text-align: left;
    color: var(--text-muted);
    user-select: none;
  }

  &:hover .title, &.menu-open .title {
    color: var(--theme, gray);
  }

  &.no-frame {
    outline-color: var(--border-strong) !important;
  }

  .no-frame-text {
    position: absolute;
    inset: 0;
    display: grid;
    place-items: center;
    background: var(--bg-canvas);
    color: var(--text-faint);
    font: var(--fs-title) var(--font-mono);
    user-select: none;
  }

  & > .centered {
    position: absolute;
    // Centered by layout, not by a transform, so the picture and its overlays
    // land on the same device pixel.
    inset: 0;
    margin: auto;
    transform: none;
    // UI-2 / 3b (first-pass guard): bound the centered frame content to the
    // container box so it can't ride up and spill over a stacked neighbor when
    // the container height resolves late. `.container` stays `overflow: visible`
    // for the title/footnote that sit outside it. NEEDS LIVE-UI ITERATION — the
    // stacked `.view` height behavior can only be tuned against a running app.
    max-width: 100%;
    max-height: 100%;
  }

  .annotations {
    pointer-events: none;
  }

  &:not(:hover, .menu-open) {
    outline: none !important;
  }
}

// While a menu is open the outline tells whose it is.
:global(body:has(.tile-menu) .frame-view:not(.menu-open)) { outline: none !important; }
:global(body:has(.tile-menu) .frame-view:not(.menu-open) > .title) { color: var(--text-muted) !important; }

:deep(.overlay) {
  background-color: rgba(0, 0, 0, 0.5);
  backdrop-filter: blur(4px) saturate(50%) brightness(80%);
  -webkit-backdrop-filter: blur(4px) saturate(50%) brightness(80%);
  color: var(--text);
  font-family: var(--font-mono);
  z-index: 10;
  white-space: pre;
}
</style>
