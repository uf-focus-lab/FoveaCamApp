<script setup lang="ts">
import type { Mat } from "core/Vision";
import type { Size, Point } from "core/Geometry";
import { computed, useId, useTemplateRef } from "vue";

import { inspectorMode } from "@lib/util/perf";
import FrameView from "./FrameView.vue";
import { rendererLoopLag } from "@lib/orchestrator/client";
import { surface, type FrameFeed } from "@lib/surface/client";
import { pagePicture } from "@lib/surface/page-picture";
import type { Stages } from "@lib/surface/stages";
import { describeTile, type PaneDescriptor } from "@lib/projection/descriptor";
import { publishTile } from "@src/composables/tile-stages";
import { windowId } from "@lib/url-state";
import { NoCheck } from "@lib/util/vue";

// A live stream with its meters. The frame surface counts them; this component
// updates when they do, twice a second.

const emit = defineEmits<{
  (
    e: "update:modelValue",
    event: (Point & Size & { buttons: number }) | null,
  ): void;
  (e: "mouse", event: (Point & Size & { buttons: number }) | null): void;
}>();

const props = defineProps({
  title: {
    type: String,
    required: false,
    default: null,
  },
  /** What the menu calls the tile, where its title says something else. */
  name: {
    type: String,
    default: undefined,
  },
  /** The picture takes a drag: what one does. */
  drags: {
    type: String,
    default: undefined,
  },
  /** The caption shows the exposure and gain in force; not where the page has them beside the picture. */
  values: {
    type: Boolean,
    default: true,
  },
  footnote: {
    type: String,
    required: false,
    default: null,
  },
  // From `usePipeView(...)` or `session.view(...)`. It carries its stream
  // address, which alone drives the projection button.
  feed: {
    type: NoCheck<FrameFeed | null | undefined>(),
    required: false,
    default: undefined,
  },
  /** Frames this page has, used without a `feed`. */
  mat: {
    type: NoCheck<Mat | null>(),
    default: null,
  },
  /** The second stream of a mix. */
  other: {
    type: NoCheck<FrameFeed | null>(),
    default: null,
  },
  stages: {
    type: NoCheck<Stages>(),
    default: () => ({}),
  },
  invert: {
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
  // Force the transport-profiling OSD lines on for this instance regardless
  // of the global toggle (Ctrl+Shift+I, `inspectorMode`).
  inspector: {
    type: Boolean,
    required: false,
    default: false,
  },
  // The project-to-window button opens a projection window for this stream;
  // the address rides the displayed payload itself.
  // Set `projectable` false to hide the button entirely (used by the projection
  // window itself, so it doesn't offer projecting a projection, and by debug
  // views whose SVG overlays would not ride along).
  projectable: {
    type: Boolean,
    required: false,
    default: true,
  },
});

const pageFeed = pagePicture(() => (props.feed ? null : props.mat));
const picture = computed(() => props.feed ?? pageFeed.value);
const frameView = useTemplateRef<InstanceType<typeof FrameView>>("frameView");
defineExpose({
  openMenu: () => frameView.value?.openMenu(),
  snapshotDisplayedFrame: async () => (await frameView.value?.snapshotDisplayedFrame()) ?? null,
});
const inspectorOn = computed(() => props.inspector || inspectorMode.value);
const meters = computed(() => (picture.value ? surface.stats.value[picture.value.ring] : undefined));

/** Seconds without a new frame, once that is long for this stream's own rate. */
const stallSeconds = computed<number | null>(() => {
  const m = meters.value;
  if (!m) return null;
  const threshold = Math.max(1500, m.hz > 0 ? 5000 / m.hz : 0);
  const idleMs = m.idleMs + surface.statsAge.value;
  return idleMs > threshold ? idleMs / 1000 : null;
});

const info = computed(() => {
  const result: Record<string, string> = {};
  const m = meters.value;
  if (picture.value) result["Resolution"] = `${picture.value.shape[1]} × ${picture.value.shape[0]}`;
  if (m && inspectorOn.value) {
    result["Seq"] = String(m.seq);
    result["Source Rate"] = `${m.sourceHz.toFixed(2)} Hz`;
    result["Coalesce"] = `${m.coalesce.toFixed(2)}x`;
    if (m.convertMs !== undefined) result["Convert"] = `${m.convertMs.toFixed(2)} ms`;
    result["Frame Age"] = m.ageMs === undefined ? "-" : `${m.ageMs.toFixed(1)} ms`;
    result["SHM"] = `gen ${m.gen} / retries ${m.retries}`;
    result["Throughput"] = `${((m.hz * m.bytes) / 1e6).toFixed(2)} MB/s`;
    result["Renderer Lag"] = `${rendererLoopLag.stats.mean.toFixed(2)} ms (max ${rendererLoopLag.stats.max.toFixed(2)})`;
  }
  // Stall badge: reuse the Frame Rate row (layout stability — no new row to
  // shift neighbors) so a frozen stream reads "STALLED n.n s".
  const stalled = stallSeconds.value;
  result["Frame Rate"] = stalled !== null ? `STALLED ${stalled.toFixed(1)} s` : `${(m?.hz ?? 0).toFixed(2)} Hz`;
  return result;
});

const HINTS = { "Frame Age": "From the sensor to the refresh after the draw. The screen shows it up to one refresh later: the browser's own delay, about 8 ms at 120 Hz." };

// Projectable pane descriptor for the project-to-window button — implicit: the
// feed carries its stream address, so any
// frame- or pipe-backed view is projectable with no extra wiring. Null (no
// frame yet / no address / `projectable` false) keeps only the fullscreen icon.
const tile = `${windowId() ?? ""}/${useId()}`;
const projection = computed<PaneDescriptor | null>(() => {
  if (!props.projectable) return null;
  const shows = describeTile(props);
  return shows && {
    ...shows,
    tile,
    title: props.title ?? undefined,
    theme: props.theme !== "gray" ? props.theme : undefined,
    invert: props.invert || undefined,
  };
});
if (props.projectable) publishTile(tile, () => projection.value);
</script>

<template>
  <FrameView
    ref="frameView"
    :feed="picture"
    :other="other"
    :stages="stages"
    :stalled="feed ? stallSeconds : null"
    :info="info"
    :values="values"
    :info-hints="HINTS"
    :title="title"
    :name="name"
    :drags="drags"
    :footnote="footnote"
    :theme="theme"
    :invert="invert"
    :width="width"
    :height="height"
    :projection="projection"
    @update:modelValue="(e) => emit('update:modelValue', e)"
    @mouse="(e) => emit('mouse', e)"
  >
    <!-- Forward EVERY slot the caller passed (default + named, e.g. #title)
         to FrameView. `#[name]` with name === "default" reaches FrameView's
         unnamed <slot>, so the default renders exactly once in its original
         position; only slots actually passed are forwarded, so untitled
         StreamViews are unchanged. -->
    <template v-for="(_, name) in $slots" #[name]="slotProps">
      <slot :name="name" v-bind="slotProps ?? {}" />
    </template>
  </FrameView>
</template>
