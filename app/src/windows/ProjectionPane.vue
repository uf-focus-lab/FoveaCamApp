<!-- -------------------------------------------------
Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
This source code is licensed under the MIT license.
You may find the full license in project root directory.
--------------------------------------------------- -->
<!--
  One projection pane. A slim VSCode-tab-like header (title + grip + close) is the DRAG
  SURFACE; the body renders the bound feed on the EXISTING payload paths:
    - {kind:"frame"} → a `useSession().frame()` ref (frame refs are already rAF-coalesced),
    - {kind:"pipe"}  → `usePipeView(id)` over the pipes session (epoch-aware).
  No new frame plumbing — the pane is a thin host over those two refs.

  Termination/rebind: a `TerminationMachine` drives
  live → frozen(cover) → rebound | terminated off observable signals — the
  channel death (`orchestratorDown`) and the feed's payload stopping/resuming
  (a pipe un-advertise nulls the payload; a fresh frame resumes it). While
  frozen the LAST frame stays on screen under a dismissible "source has closed"
  cover; a rebind (frames flow again) clears it; the grace timer promotes to
  terminated only if nothing returns. The window's auto-close watches the
  aggregate status via `reportStatus`.

  Drop zones: the pane body is a drop target — the pointer
  position picks a VSCode-style zone (edge quadrant = split, center =
  move/swap); a live highlight previews where the drop lands.
-->
<script setup lang="ts">
import { computed, inject, onScopeDispose, ref, shallowRef, watch, type Ref } from "vue";
import { useSession, usePipeView, orchestratorDown } from "@lib/orchestrator/client";
import { defineContract } from "@lib/orchestrator/protocol";
import type { FrameFeed } from "@lib/surface/client";
import type { Stages } from "@lib/surface/stages";
import StreamView from "../components/StreamView.vue";
import FrameView from "../components/FrameView.vue";
import { makeMat } from "@lib/mat";
import type { Mat } from "core/Vision";
import { subscribeViewerFrame, type MirroredPicture, type ViewerFrameMsg } from "@src/viewer/viewer-frame-bridge";
import { paneLabel, parseDragPayload, serializeDragPayload, type Pane, type PaneSource } from "@lib/projection/descriptor";
import { dropZoneAt, PANE_MIME } from "@lib/projection/dnd";
import type { DropZone } from "@lib/projection/split-tree";
import { TerminationMachine, type PaneLifecycle } from "@lib/projection/termination";
import { followTile } from "@src/composables/tile-stages";
import { PROJECTION_CTL } from "./projection-context";

const props = defineProps<{ pane: Pane }>();
const ctl = inject(PROJECTION_CTL)!;

// Minimal read-only contract for a frame pane — same anonymous shape the
// single-stream projection window used: empty state + the near-universal
// `ready` telemetry flag (an idle note, distinct from the closed cover).
const frameContract = defineContract({
  state: {},
  telemetry: { ready: true as boolean },
  frames: [] as const,
  commands: {},
});

// ---- Source binding (one of the two existing payload paths) ----------------
const isPipe = computed(() => props.pane.source.kind === "pipe");
// A viewer TILE-mirror source (viewer-tiles-split-and-project.md): frames arrive
// over the BroadcastChannel bridge, NOT the orchestrator payload paths below.
const isViewer = computed(() => props.pane.source.kind === "viewer");
const frameSession =
  props.pane.source.kind === "frame"
    ? useSession(frameContract, props.pane.source.session)
    : null;
const source = props.pane.source;
const feedOf = (source: PaneSource | undefined): Readonly<Ref<FrameFeed | null>> =>
  source?.kind === "pipe" ? usePipeView(source.id)
  : source?.kind === "frame" ? useSession(frameContract, source.session).view(source.frame)
  : shallowRef(null);
const live = feedOf(source);
const other = feedOf(props.pane.other);
const lastOther = shallowRef<FrameFeed | null>(null);
watch(other, (feed) => { if (feed) lastOther.value = feed; }, { immediate: true });
const stages = followTile(props.pane);

// The last feed shown: a frozen pane keeps its last picture.
const lastFeed = shallowRef<FrameFeed | null>(null);
const shown = computed(() => live.value ?? lastFeed.value);

// ---- Termination machine ---------------------------------------------------
const status = ref<PaneLifecycle>("live");
const coverVisible = ref(false);
const machine = new TerminationMachine({
  onChange: (s) => {
    status.value = s.status;
    coverVisible.value = s.coverVisible;
    ctl.reportStatus(props.pane.id, s.status);
  },
});
onScopeDispose(() => machine.dispose());

// Payload transitions → lost/returned. A fresh frame after any loss rebinds; a
// payload dropping to null AFTER we've shown a frame (pipe un-advertise) freezes.
watch(
  live,
  (p, prev) => {
    if (p) {
      lastFeed.value = p;
      if (status.value !== "live") machine.sourceReturned();
    } else if (prev && lastFeed.value) {
      machine.sourceLost();
    }
  },
  { immediate: true },
);
// Channel death (orchestratorDown) freezes every frame/pipe pane; the grace
// timer then waits for a new instance's frames to resume (→ rebind) before
// terminating. A viewer-mirror pane is NOT orchestrator-bound — its liveness is
// the BroadcastChannel watchdog below, so the channel death must not freeze it.
watch(orchestratorDown, (down) => {
  if (down && !isViewer.value) machine.sourceLost();
});

// ---- Viewer tile-mirror path -----------------------------------------------
// Subscribe to the viewer's re-broadcast of the tile's resolved Mat; rebuild a
// Mat<Uint8Array> from each message and feed FrameView. Prolonged no-frame
// drives the same freeze/cover machine (sourceLost); a fresh frame rebinds
// (sourceReturned) — mirroring the frame/pipe lifecycle without touching it.
const mirrored = shallowRef<{ mat: Mat<Uint8Array>; other: Mat<Uint8Array> | null; stages: Stages } | null>(null);
const matOf = ({ buffer, width, height, channels }: MirroredPicture) => makeMat(new Uint8Array(buffer), [height, width], channels);
// A tile that stops mirroring (viewer closed / tile removed) is treated as a
// lost source after this quiet window (well above the viewer frameTick cadence).
const VIEWER_NO_FRAME_MS = 2000;
let frameWatchdog: ReturnType<typeof setTimeout> | null = null;
function armWatchdog(): void {
  if (frameWatchdog) clearTimeout(frameWatchdog);
  frameWatchdog = setTimeout(() => machine.sourceLost(), VIEWER_NO_FRAME_MS);
}
function onViewerFrame(m: ViewerFrameMsg): void {
  mirrored.value = { mat: matOf(m), other: m.other && matOf(m.other), stages: m.stages };
  if (status.value !== "live") machine.sourceReturned();
  armWatchdog();
}
if (props.pane.source.kind === "viewer") {
  const src = props.pane.source;
  const sub = subscribeViewerFrame(src.recording, src.tileKey, onViewerFrame);
  onScopeDispose(() => {
    sub.close();
    if (frameWatchdog) clearTimeout(frameWatchdog);
  });
}

// Idle note (frame panes only): the source session paused but the channel is
// alive — distinct from the "source has closed" cover.
const idle = computed(
  () => !isPipe.value && status.value === "live" && frameSession?.telemetry.ready === false,
);

const title = computed(() => paneLabel(props.pane));

// Is there a frame on screen? (`shown` for frame/pipe, the mirrored Mat for a
// viewer source.) Drives the "Waiting…" notice uniformly across source kinds.
const hasFrame = computed(() => (isViewer.value ? !!mirrored.value : !!shown.value));

// FrameView's own title bar is redundant here — the pane header already owns the
// title, and the bar would be clipped by the body's overflow regardless. Pass
// null to suppress it (FrameView treats null title as "no bar"; StreamView
// relies on the same), laundered to string to satisfy the `type: String` prop.
const noFrameTitle = null as unknown as string;

// ---- Header drag (the drag surface) ----------------------------------------
function onHeaderDragStart(e: DragEvent): void {
  if (!e.dataTransfer) return;
  ctl.beginDrag(props.pane.id);
  e.dataTransfer.setData(
    PANE_MIME,
    serializeDragPayload({ pane: props.pane, srcWindowId: ctl.windowId, origin: "projection" }),
  );
  e.dataTransfer.effectAllowed = "copyMove";
}
function onHeaderDragEnd(e: DragEvent): void {
  ctl.endDrag(props.pane.id, e.dataTransfer?.dropEffect ?? "none");
}

// ---- Drop target (the whole pane; zone from the pointer) -------------------
const dropZone = ref<DropZone | null>(null);
const body = ref<HTMLElement | null>(null);

function zoneFromEvent(e: DragEvent): DropZone {
  const el = body.value;
  if (!el) return "center";
  const r = el.getBoundingClientRect();
  return dropZoneAt((e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height);
}
function hasPaneData(e: DragEvent): boolean {
  return !!e.dataTransfer && Array.from(e.dataTransfer.types).includes(PANE_MIME);
}
function onDragOver(e: DragEvent): void {
  if (!hasPaneData(e)) return;
  e.preventDefault();
  if (e.dataTransfer) {
    // Clamp dropEffect to what the SOURCE allows: an app-origin drag advertises
    // `effectAllowed:"copy"` (copy-only), so forcing "move" would make the
    // browser REFUSE the drop — read effectAllowed and only offer move when the
    // source permits it. Otherwise Alt = copy, default = move.
    const allowed = e.dataTransfer.effectAllowed;
    e.dataTransfer.dropEffect =
      allowed === "copy" || allowed === "copyLink" || allowed === "link"
        ? "copy"
        : e.altKey
          ? "copy"
          : "move";
  }
  dropZone.value = zoneFromEvent(e);
}
function onDragLeave(e: DragEvent): void {
  // Ignore leaves into child elements (relatedTarget still inside the pane).
  if (body.value && e.relatedTarget instanceof Node && body.value.contains(e.relatedTarget))
    return;
  dropZone.value = null;
}
function onDrop(e: DragEvent): void {
  if (!hasPaneData(e)) return;
  e.preventDefault();
  const zone = zoneFromEvent(e);
  dropZone.value = null;
  const payload = parseDragPayload(e.dataTransfer!.getData(PANE_MIME));
  if (!payload) return;
  ctl.dropOnPane(props.pane.id, zone, payload, { alt: e.altKey });
}
</script>

<template>
  <div class="pane" :class="{ dragover: dropZone !== null }">
    <!-- Slim header = the drag surface (grip + title + close). -->
    <div
      class="pane-header"
      :draggable="true"
      :title="title"
      @dragstart="onHeaderDragStart"
      @dragend="onHeaderDragEnd"
    >
      <span class="grip" aria-hidden="true">⋮⋮</span>
      <span class="pane-title">{{ title }}</span>
      <span v-if="status === 'terminated'" class="term-tag" title="Source terminated">ended</span>
      <button class="close" title="Close pane" @click="ctl.closePane(pane.id)">✕</button>
    </div>

    <!-- Body = the feed + the drop target + overlays. -->
    <div
      class="pane-body"
      ref="body"
      @dragover="onDragOver"
      @dragleave="onDragLeave"
      @drop="onDrop"
    >
      <StreamView
        v-if="!isViewer"
        class="pane-stream"
        flush
        :feed="shown"
        :other="other ?? lastOther"
        :stages="stages"
        :projectable="false"
        :theme="pane.theme ?? 'gray'"
        :invert="pane.invert"
        width="100%"
        height="100%"
      />
      <!-- Viewer tile mirror: the Mat rides the BroadcastChannel bridge, so it
           feeds FrameView directly (no orchestrator payload). No project button
           on a projection of a projection (`:title` null hides the icon bar). -->
      <FrameView
        v-else
        class="pane-stream"
        flush
        v-bind="mirrored ?? {}"
        :title="noFrameTitle"
        :theme="pane.theme ?? 'gray'"
        :invert="pane.invert"
        width="100%"
        height="100%"
      />

      <div v-if="!hasFrame" class="notice">Waiting for {{ title }}…</div>
      <div v-else-if="idle" class="idle-note">source idle — last frame</div>

      <!-- Frozen cover — dismissible, distinct from the idle note. -->
      <div v-if="coverVisible" class="cover" role="status">
        <div class="cover-text">source has closed</div>
        <button class="cover-dismiss" @click="machine.dismissCover()">Dismiss</button>
      </div>

      <!-- Drop-zone highlight (VSCode-style). -->
      <div v-if="dropZone" class="drop-hint" :class="`zone-${dropZone}`" aria-hidden="true"></div>
    </div>
  </div>
</template>

<style scoped lang="scss">
.pane {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  background: var(--bg-canvas);
  outline: 1px solid var(--border);
  &.dragover {
    outline-color: var(--accent-bright);
  }
}

.pane-header {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: var(--sp-4);
  height: var(--h-control);
  padding: 0 var(--sp-4);
  background: var(--bg-chrome);
  border-bottom: 1px solid var(--border);
  color: var(--text-muted);
  font-size: var(--fs-label);
  cursor: grab;
  user-select: none;
  &:active {
    cursor: grabbing;
  }

  .grip {
    color: var(--text-disabled);
    letter-spacing: -0.2ch;
  }
  .pane-title {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .term-tag {
    color: var(--danger-text);
    font-size: var(--fs-label);
  }
  .close {
    background: none;
    border: none;
    color: var(--text-faint);
    cursor: pointer;
    padding: 0 var(--sp-2);
    &:hover {
      color: var(--text);
    }
  }
}

.pane-body {
  position: relative;
  flex: 1;
  min-height: 0;
  overflow: hidden;

  .pane-stream {
    width: 100%;
    height: 100%;
  }
}

.notice {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--text-faint);
  font-size: var(--fs-body);
  text-align: center;
  padding: var(--sp-12);
  pointer-events: none;
}

.idle-note {
  position: absolute;
  top: var(--sp-8);
  right: var(--sp-8);
  color: var(--text-dim);
  background: #000a; /* translucent scrim over the canvas (alpha kept literal) */
  border: 1px solid var(--tint-3);
  border-radius: var(--radius);
  padding: var(--sp-2) var(--sp-8);
  font-size: var(--fs-label);
  pointer-events: none;
}

.cover {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--sp-8);
  background: #000a; /* dim the frozen frame beneath (alpha kept literal) */
  backdrop-filter: blur(1px);

  .cover-text {
    color: var(--danger-text);
    font-size: var(--fs-title);
  }
  .cover-dismiss {
    background: var(--bg-elevated);
    color: var(--text);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    padding: var(--sp-4) var(--sp-12);
    cursor: pointer;
    &:hover {
      border-color: var(--border-muted);
    }
  }
}

// VSCode-style drop preview: a translucent accent block over the half/center
// the drop will land in. Snap (no transition).
.drop-hint {
  position: absolute;
  background: color-mix(in srgb, var(--accent-bright) 30%, transparent);
  outline: 1px solid var(--accent-bright);
  pointer-events: none;
  &.zone-center {
    inset: 0;
  }
  &.zone-left {
    top: 0;
    bottom: 0;
    left: 0;
    width: 50%;
  }
  &.zone-right {
    top: 0;
    bottom: 0;
    right: 0;
    width: 50%;
  }
  &.zone-top {
    left: 0;
    right: 0;
    top: 0;
    height: 50%;
  }
  &.zone-bottom {
    left: 0;
    right: 0;
    bottom: 0;
    height: 50%;
  }
}
</style>
