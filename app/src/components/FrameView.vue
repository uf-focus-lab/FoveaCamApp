<script lang="ts">
export type TransformFunction = (mat: any) => any;
</script>

<script setup lang="ts">
import type { Mat } from "core/Vision";
import type { Point, Size } from "core/Geometry";
import {
  computed,
  onBeforeUnmount,
  ref,
  shallowRef,
  StyleValue,
  useTemplateRef,
  watch,
} from "vue";
import { FontAwesomeIcon as Icon } from "@fortawesome/vue-fontawesome";
import { faExpand, faUpRightFromSquare } from "@fortawesome/free-solid-svg-icons";

import ElementSize from "@lib/element-size";
import { NoCheck } from "@lib/util/vue";
import { pointerObscured } from "@lib/pointer-obscured";
import { frameLatest } from "@src/composables/liveInput";
import { snapshotPreviewFrame, type PreviewCaptureFrame } from "@lib/capture-preview";
import type { StreamPayload } from "@lib/orchestrator/client";
import FrameOverlay from "./FrameOverlay.vue";
import { clamp } from "@lib/util";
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
  footnote: {
    type: String,
    required: false,
    default: null,
  },
  mat: {
    type: NoCheck<Mat | null>(),
    required: false,
    default: null,
  },
  frameImage: {
    type: NoCheck<ImageData | null>(),
    default: null,
  },
  fullscreen: {
    type: Boolean,
    default: true,
  },
  transform: {
    type: NoCheck<TransformFunction | undefined>(),
    required: false,
    default: undefined,
  },
  snapshotSource: {
    type: NoCheck<StreamPayload | null>(),
    default: null,
  },
  overlay: {
    type: NoCheck<Boolean | Record<string, string>>(),
    required: false,
    default: {},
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
  /** The canvas shows this payload for the first time. */
  (e: "drawn", source: StreamPayload): void;
}>();

const container = useTemplateRef<HTMLDivElement>("container");
const canvas = useTemplateRef<HTMLCanvasElement>("canvas");

// Element fullscreen and projection use separate controls.
function expand(): void {
  container.value?.requestFullscreen();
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
const canvasSize = new ElementSize(canvas);
const overlayToggle = ref(false);

const image = shallowRef<ImageData | null>(null);

const paintedGainDb = ref(0);
const canvasFilter = computed(() => {
  const db = paintedGainDb.value;
  const filters = [];
  if (db) filters.push(`brightness(${10 ** (db / 20)})`);
  if (props.invert) filters.push("invert(1)");
  return filters.join(" ") || undefined;
});

const canvasStyle = computed(() => {
  if (!image.value) return {};
  const { width: w0, height: h0 } = size;
  const { width: w1, height: h1 } = image.value;
  if (!(w0 && h0 && w1 && h1)) return {};
  const ratio = Math.min(w0 / w1, h0 / h1);
  return {
    width: `${w1 * ratio}px`,
    height: `${h1 * ratio}px`,
    // CSS composites the gain into the display without changing the canvas backing store.
    filter: canvasFilter.value,
  };
});

// --- paint path ---------------------------------------------------------------
// putImageData is a SYNCHRONOUS full-res raster on the Vue main thread — per
// frame per view (~9 MB for a 1920×1200 RGBA frame, even in a 300 px tile).
// createImageBitmap decodes ASYNC (off the main thread) and drawImage blits
// the GPU-resident bitmap; the canvas backing store keeps the image's native
// dimensions (template :width/:height), so sizing/inspector/annotation
// semantics are unchanged — only the raster cost moves off the loop.
// putImageData remains the fallback where bitmap creation fails.
let paintSeq = 0; // stale-frame guard across the async decode
let imageSource: StreamPayload | null = null;
let painted: { canvas: HTMLCanvasElement; width: number; height: number; source: StreamPayload } | null = null;
/** A repaint of the payload already shown is not a new frame. */
let announced: StreamPayload | null = null;
function announce(source: StreamPayload | null): void {
  if (source && source !== announced) emit("drawn", source);
  announced = source;
}
async function paint(img: ImageData, source: StreamPayload | null): Promise<void> {
  const seq = ++paintSeq;
  try {
    const bitmap = await createImageBitmap(img);
    // A newer frame finished decoding (or the frame changed) while we awaited.
    if (seq !== paintSeq || image.value !== img) return bitmap.close();
    const ctx = canvas.value?.getContext("2d");
    if (ctx) {
      // REPLACE semantics, matching putImageData: the default source-over
      // drawImage BLENDS, so a frame's transparent pixels pass the previous
      // frame's leftovers through instead of showing the element behind the
      // canvas (matters for alpha-carrying views).
      ctx.globalCompositeOperation = "copy";
      ctx.drawImage(bitmap, 0, 0);
      paintedGainDb.value = source?.meta?.gainApplied ? 0 : source?.meta?.gain?.digitalGainDb ?? 0;
      painted = source ? { canvas: ctx.canvas, width: img.width, height: img.height, source } : null;
      announce(source);
    }
    bitmap.close(); // release the GPU/decoder copy eagerly
  } catch {
    // Bitmap creation unavailable/failed — synchronous fallback.
    if (seq !== paintSeq || image.value !== img) return;
    const ctx = canvas.value?.getContext("2d");
    if (ctx) {
      ctx.putImageData(img, 0, 0);
      paintedGainDb.value = source?.meta?.gainApplied ? 0 : source?.meta?.gain?.digitalGainDb ?? 0;
      painted = source ? { canvas: ctx.canvas, width: img.width, height: img.height, source } : null;
      announce(source);
    }
  }
}

watch(canvas, (canvas) => {
  // (Re)mount: repaint the last frame onto the fresh canvas.
  if (canvas && image.value) void paint(image.value, imageSource);
});

function snapshotDisplayedFrame(): PreviewCaptureFrame | null {
  if (!painted || painted.canvas !== canvas.value) return null;
  const { canvas: el, width, height, source } = painted;
  if (el.width !== width || el.height !== height) return null;
  const context = el.getContext("2d");
  if (!context) return null;
  const { data } = context.getImageData(0, 0, width, height);
  return snapshotPreviewFrame({ ...source, data: data.buffer, shape: [height, width], channels: 4 });
}

defineExpose({ snapshotDisplayedFrame });

const mat = computed(() => {
  let { mat, transform } = props;
  if (!mat) return null;
  try {
    if (transform) mat = transform(mat);
  } catch (e) {
    console.error("Error applying transform to mat:", e);
    return null;
  }
  return mat;
});

function expandToRGBA(src: Uint8Array, channels: 1 | 3): Uint8Array {
  const pixels = src.length / channels;
  const out = new Uint8Array(pixels * 4);
  if (channels === 1) {
    for (let i = 0, j = 0; i < src.length; i++, j += 4) {
      out[j] = out[j + 1] = out[j + 2] = src[i];
      out[j + 3] = 255;
    }
  } else {
    for (let i = 0, j = 0; i < src.length; i += 3, j += 4) {
      out[j] = src[i];
      out[j + 1] = src[i + 1];
      out[j + 2] = src[i + 2];
      out[j + 3] = 255;
    }
  }
  return out;
}

watch(
  [() => props.frameImage, mat],
  ([frame, mat]) => {
    if (frame) {
      imageSource = null;
      image.value = frame;
      void paint(frame, null);
      return;
    }
    if (!mat) return (image.value = null);
    if (!(mat instanceof Uint8Array)) {
      console.error("FrameView: expected a Uint8Array Mat, got", mat);
      return (image.value = null);
    }
    const [height, width] = mat.shape;
    let data: Uint8Array;
    switch (mat.channels) {
      case 1:
      case 3:
        data = expandToRGBA(mat, mat.channels);
        break;
      case 4:
        data = mat;
        break;
      default:
        console.error(`Unsupported number of channels: ${mat.channels}`);
        return (image.value = null);
    }
    const clamped = new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength);
    imageSource = props.snapshotSource;
    image.value = new ImageData(
      clamped as Uint8ClampedArray<ArrayBuffer>,
      width,
      height,
    );
    void paint(image.value, imageSource);
  },
  { immediate: true },
);

const overlayEntries = computed(() => {
  if (!props.overlay) return [];
  const entries = Object.entries(props.overlay);
  const pad = Math.max(...entries.map(([k]) => k.length)) + 1;
  return entries.map(([k, v]) => k.padEnd(pad, " ") + ": " + v);
});

const style = computed<StyleValue>(() => {
  const ret: StyleValue = {
    marginTop: props.flush ? 0 : "1.6em",
    fontSize: `min(1.2em, ${size.width / 20}px)`,
    "--theme": props.theme,
  };
  if (props.footnote !== null) ret.marginBottom = "1.6em";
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
  const { buttons } = e;
  const { width: iw = 0, height: ih = 0 } = image.value ?? {};
  if (!canvas.value)
    return { x: iw / 2, y: ih / 2, width: iw, height: ih, buttons };
  const rect = canvas.value.getBoundingClientRect();
  const cx = e.clientX - rect.left;
  const cy = e.clientY - rect.top;
  const { width: cw, height: ch } = canvasSize;
  const x = clamp((cx / cw) * iw, [0, iw]);
  const y = clamp((cy / ch) * ih, [0, ih]);
  return {
    x,
    y,
    width: iw,
    height: ih,
    buttons,
  };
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

function mix<T, P>(t: T, p: P): T & P {
  return {
    ...t,
    ...p,
  };
}
</script>

<template>
  <div
    class="container"
    :class="{ 'no-frame': !image }"
    :style="style"
    ref="container"
    @mousedown.right.prevent="overlayToggle = !overlayToggle"
  >
    <div class="title" v-if="title !== null || !!$slots.title">
      <span>{{ title }}</span>
      <div class="title-slot">
        <slot name="title"></slot>
      </div>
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
        @click="expand"
      >
        <Icon :icon="faExpand" />
      </button>
    </div>
    <div class="footnote" v-if="footnote !== null">
      {{ footnote }}
    </div>
    <slot name="suffix"></slot>
    <template v-if="image">
      <canvas
        ref="canvas"
        class="centered"
        v-show="image"
        :width="image?.width"
        :height="image?.height"
        :style="canvasStyle"
        @mousedown="(e) => [track(e), mouseEdge(pointerAt(e))]"
        @mousemove="(e) => hover.push(pointerAt(e))"
        @mouseleave="mouseEdge(null)"
        @mouseenter="(e) => mouseEdge(pointerAt(e))"
        @mouseup="(e) => mouseEdge(pointerAt(e))"
      ></canvas>
      <FrameOverlay
        v-if="overlay && overlayToggle"
        class="frame-info centered"
        display="flex"
        :font-size="4"
      >
        <div
          v-for="(line, i) in overlayEntries"
          :key="i"
          style="margin: 0.2em 0"
        >
          {{ line }}
        </div>
      </FrameOverlay>
      <svg
        :viewBox="viewBox"
        class="annotations centered"
        :width="canvasSize.width + 'px'"
        :height="canvasSize.height + 'px'"
      >
        <slot></slot>
      </svg>
    </template>
    <slot v-else name="empty">
      <FrameOverlay class="no-frame-text centered" display="flex" :font-size="10">
        No Frame
      </FrameOverlay>
    </slot>
  </div>
</template>

<style scoped lang="scss">
.container {
  position: relative;
  background-color: var(--bg-canvas);
  background: repeating-linear-gradient(
    45deg,
    var(--bg-chrome),
    var(--bg-chrome) 10px,
    var(--bg-app) 10px,
    var(--bg-app) 20px
  );
  overflow: visible;
  outline: 2px solid var(--theme, gray);

  .title {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 100%;
    height: 2em;
    line-height: 2em;
    font-size: 0.8em;
    text-align: left;
    color: gray;
    user-select: none;
    display: flex;
    align-items: center;

    .title-slot {
      flex: 1;
      display: flex;
      align-items: center;
      min-width: 0;
      overflow: hidden;
      justify-content: flex-start;
    }

    .titlebar-icon {
      background: none;
      border: none;
      color: inherit;
      cursor: pointer;
      padding: 0 0.5ch;
      opacity: 0.5;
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
    }
  }

  .footnote {
    position: absolute;
    left: 0;
    right: 0;
    top: 100%;
    height: 2em;
    line-height: 2em;
    font-size: 0.8em;
    text-align: left;
    color: gray;
    user-select: none;
  }

  &:hover .title {
    color: var(--theme, gray);
  }

  canvas {
    margin: 0;
  }

  .frame-info {
    flex-direction: column;
    justify-content: center;
    align-items: left;
    overflow-y: scroll;
  }

  &.no-frame {
    outline-color: var(--border-strong) !important;
  }

  .no-frame-text {
    color: var(--text-disabled);
    justify-content: center;
    align-items: center;
    padding: 0;
  }

  & > .centered {
    position: absolute;
    top: 50%;
    left: 50%;
    transform: translate(-50%, -50%);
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

  &:not(:hover) {
    outline: none !important;
  }
}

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
