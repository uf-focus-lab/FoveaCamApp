<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { overlay } from "@src/components/overlay";
import { sessionDown } from "@src/components/crash-bar";
import { current_recording, type StreamInfo } from ".";
import { elapsedText } from "./elapsed";
import RecordControls from "./RecordControls.vue";

const unavailable = computed(() => sessionDown.value ? "Orchestrator stopped" : current_recording.value ? current_recording.value.unavailable : "Recording is not available in this app");
const isRecording = computed(
  () => current_recording.value?.active.value ?? false,
);
const actionLabel = computed(() => isRecording.value ? "Stop recording" : "Record");
const tooltip = computed(() => isRecording.value && !sessionDown.value ? "Stop recording (Cmd/Ctrl-R)"
  : unavailable.value || "Record video: choose where, then Start · Cmd/Ctrl-R starts at once");
const streams = computed(() => current_recording.value?.streams);
/** The table of the streams: a preview under the pointer, or kept open by the time's button until the recording ends. */
const hover = ref(false);
const kept = ref(false);
/** The columns after the stream's name. A frame published is written or dropped, and a drop has one of the three causes. */
const COLUMNS: { name: string; title: string; text(stream: StreamInfo): string; drops?: (stream: StreamInfo) => number }[] = [
  { name: "pub", title: "Frames the stream offered", text: (s) => String(s.frames + s.dropped) },
  { name: "wrote", title: "Frames written", text: (s) => String(s.frames) },
  { name: "fps", title: "Frames written per second", text: (s) => s.fps.toFixed(1) },
  { name: "size", title: "Written so far", text: (s) => formatSize(s.bytes) },
  ...([["drops", "Frames lost, by any cause", (s) => s.dropped], ["queue", "Lost: the writer fell behind", (s) => s.droppedQueue ?? 0],
    ["burst", "Lost: a burst arrived between two writes", (s) => s.droppedRing ?? 0], ["zip", "Lost: the compressor fell behind the camera", (s) => s.droppedUpstream ?? 0],
  ] satisfies [string, string, (stream: StreamInfo) => number][]).map(([name, title, drops]) => ({ name, title, drops, text: (s: StreamInfo) => String(drops(s)) })),
];
const elapsed = ref(0);
let clock: ReturnType<typeof setInterval> | undefined;
watch(isRecording, (on) => {
  clearInterval(clock);
  elapsed.value = 0;
  if (!on) return void (kept.value = false);
  const since = performance.now();
  clock = setInterval(() => (elapsed.value = performance.now() - since), 250);
}, { immediate: true });

// Cmd/Ctrl-R consumer. Main rebinds plain
// Cmd/Ctrl-R off reload and pushes `recorder:trigger` to the focused window;
// here it toggles recording where a context exists — start (resolving the save
// path exactly like RecordControls' Start button) / stop — else a no-op.
let triggerBusy = false;
async function handleRecorderTrigger(): Promise<void> {
  if (triggerBusy) return;
  const rec = current_recording.value;
  if (!rec || sessionDown.value) return; // no recording context here → no-op
  triggerBusy = true;
  try {
    if (rec.active.value) {
      await rec.stop();
    } else if (!rec.unavailable) {
      const started = await rec.startInRun();
      if (!started && current_recording.value === rec && !rec.active.value)
        overlay.value = { overlay: RecordControls };
    }
  } finally {
    triggerBusy = false;
  }
}

let disposeTrigger: (() => void) | null = null;
onMounted(() => {
  window.addEventListener("keydown", closeTable);
  disposeTrigger =
    window.foveaBridge?.onRecorderTrigger?.(() => void handleRecorderTrigger()) ??
    null;
});
onBeforeUnmount(() => {
  disposeTrigger?.();
  disposeTrigger = null;
  clearInterval(clock);
  window.removeEventListener("keydown", closeTable);
});
function closeTable(e: KeyboardEvent) {
  if (e.key === "Escape") kept.value = hover.value = false;
}

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024)
    return (bytes / (1024 * 1024 * 1024)).toFixed(1) + " GB";
  return (bytes / (1024 * 1024)).toFixed(1) + " MB";
}

function handleClick() {
  if (isRecording.value) {
    current_recording.value?.stop();
  } else if (!unavailable.value) {
    overlay.value = { overlay: RecordControls };
  }
}
</script>

<template>
  <div class="record-btn-wrap" @mouseenter="hover = true" @mouseleave="hover = false">
    <button type="button" class="elapsed" :class="{ on: isRecording }" :aria-expanded="isRecording && kept" :aria-hidden="!isRecording"
      aria-label="Recorded streams" :title="kept ? 'Close the table of the streams' : 'Keep the table of the streams open'" @click="kept = !kept">{{ elapsedText(elapsed) }}</button>
    <button
      type="button"
      class="record-toggle"
      :class="{ active: isRecording }"
      :title="tooltip"
      :aria-label="actionLabel"
      :disabled="sessionDown || !isRecording && !!unavailable"
      @click="handleClick"
    >
      <span class="outline"><span class="mark" /></span>
    </button>
    <div v-if="isRecording && (hover || kept) && streams" class="streams" :class="{ kept }">
      <table aria-label="Recorded streams">
        <thead>
          <tr><th></th><th v-for="{ name, title } in COLUMNS" :key="name" :title="title">{{ name }}</th></tr>
        </thead>
        <tbody>
          <tr v-for="[name, stream] of streams" :key="name">
            <th scope="row">{{ name }}</th>
            <td v-for="column in COLUMNS" :key="column.name" :title="column.title"
              :class="column.drops && (column.drops(stream) ? 'lost' : 'none')">{{ column.text(stream) }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>

<style scoped lang="scss">
.record-btn-wrap {
  position: relative;
  display: flex;
  align-items: center;
  gap: var(--sp-4);
}
// Keeps its place while nothing records.
.elapsed {
  block-size: var(--h-control);
  padding: 0;
  border: 0;
  background: none;
  cursor: pointer;
  &:hover { text-decoration: underline; }
  min-inline-size: 5ch;
  color: var(--danger-text);
  font: var(--fs-label) var(--font-mono);
  text-align: end;
  &:not(.on) { visibility: hidden; }
}

.record-toggle {
  display: grid;
  place-items: center;
  inline-size: var(--h-control);
  block-size: var(--h-control);
  background: none;
  border: none;
  padding: 0;
  margin: 0;
  cursor: pointer;
  color: inherit;
  border-radius: var(--radius);
  // Critical control (record toggle): instant hover feedback, no transition
  // (realtime feedback / snap over smooth).
  outline: 1px solid transparent;

  &:enabled:hover {
    background: var(--tint-1);
  }

  &:enabled:not(.active):hover:not(:focus-visible) {
    outline: 1px solid var(--border-muted);
  }

  &:focus-visible {
    outline: 2px solid var(--accent-bright);
    outline-offset: 1px;
  }

  // A dot starts, a square stops.
  .outline {
    display: grid;
    place-items: center;
    box-sizing: border-box;
    inline-size: 18px;
    block-size: 18px;
    border: 1.5px solid currentColor;
    border-radius: 50%;
  }
  .mark {
    inline-size: 9px;
    block-size: 9px;
    border-radius: 50%;
    background: currentColor;
  }

  &.active {
    color: var(--danger-text);
    .mark { border-radius: 1px; background: var(--danger-strong); }
  }

  &:disabled {
    cursor: not-allowed;
    opacity: 0.5;
  }
}

// Under the row of captions; the room over it bridges the way of the pointer from the button.
.streams {
  position: absolute;
  inset: 100% 0 auto auto;
  z-index: 100;
  &::before { content: ""; display: block; block-size: calc(var(--sp-4) + var(--sp-8) + var(--h-caption) + var(--sp-2)); }
  &.kept { pointer-events: none; > * { pointer-events: auto; } }
  -webkit-app-region: no-drag;
}
table {
  display: block;
  padding: var(--sp-6) var(--sp-8);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius);
  background: var(--bg-panel-alt);
  box-shadow: 0 6px 18px var(--shadow);
  color: var(--text);
  font: var(--fs-label)/var(--h-table-row) var(--font-mono);
  font-variant-numeric: tabular-nums;
  text-align: end;
  white-space: nowrap;
}
th, td { padding: 0 var(--sp-4); }
th { color: var(--text-muted); font-weight: inherit; }
th[scope] { text-align: start; }
.none { color: var(--text-muted); }
.lost { color: var(--danger-text); }
</style>
