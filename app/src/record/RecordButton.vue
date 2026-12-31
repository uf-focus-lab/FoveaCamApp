<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { overlay } from "@src/components/overlay";
import { sessionDown } from "@src/components/crash-bar";
import { current_recording } from ".";
import { elapsedText } from "./elapsed";
import RecordControls from "./RecordControls.vue";

const unavailable = computed(() => sessionDown.value ? "Orchestrator stopped" : current_recording.value ? current_recording.value.unavailable : "Recording is not available in this app");
const isRecording = computed(
  () => current_recording.value?.active.value ?? false,
);
const actionLabel = computed(() => isRecording.value ? "Stop recording" : "Recording settings");
const tooltip = computed(() => isRecording.value && !sessionDown.value ? actionLabel.value : unavailable.value || actionLabel.value);
const streams = computed(() => current_recording.value?.streams);
const hover = ref(false);
const elapsed = ref(0);
let clock: ReturnType<typeof setInterval> | undefined;
watch(isRecording, (on) => {
  clearInterval(clock);
  elapsed.value = 0;
  if (!on) return;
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
  disposeTrigger =
    window.foveaBridge?.onRecorderTrigger?.(() => void handleRecorderTrigger()) ??
    null;
});
onBeforeUnmount(() => {
  disposeTrigger?.();
  disposeTrigger = null;
  clearInterval(clock);
});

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
  <div class="record-btn-wrap">
    <span class="elapsed" :class="{ on: isRecording }" :aria-hidden="!isRecording" title="Recording time">{{ elapsedText(elapsed) }}</span>
    <button
      type="button"
      class="record-toggle"
      :class="{ active: isRecording }"
      :title="tooltip"
      :aria-label="actionLabel"
      :disabled="sessionDown || !isRecording && !!unavailable"
      @click="handleClick"
      @mouseenter="hover = true"
      @mouseleave="hover = false"
    >
      <span class="outline"><span class="mark" /></span>
    </button>
    <table v-if="isRecording && hover && streams" class="record-tooltip">
      <thead>
        <tr>
          <th></th>
          <th>pub</th>
          <th>wrote</th>
          <th>fps</th>
          <th>size</th>
          <th>drops</th>
        </tr>
      </thead>
      <tbody>
        <!-- published = written + drops (pinned invariant); the drops cell
             splits writer behind (q), arrival burst (r) and compressor behind
             (z). -->
        <tr v-for="[name, info] of streams" :key="name">
          <td class="stream-name">{{ name }}</td>
          <td class="stream-pub">{{ info.frames + info.dropped }}</td>
          <td class="stream-frames">{{ info.frames }}</td>
          <td class="stream-fps">{{ info.fps.toFixed(1) }}</td>
          <td class="stream-bytes">{{ formatSize(info.bytes) }}</td>
          <td
            v-if="info.dropped"
            class="stream-dropped"
            title="q: the writer fell behind&#10;r: a burst arrived between writes&#10;z: the compressor fell behind the camera"
          >
            -{{ info.dropped }}
            <span class="drop-cause">(q{{ info.droppedQueue ?? 0 }}/r{{ info.droppedRing ?? 0 }}/z{{ info.droppedUpstream ?? 0 }})</span>
          </td>
          <td v-else class="stream-dropped ok">0</td>
        </tr>
      </tbody>
    </table>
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

.record-tooltip {
  position: absolute;
  top: 100%;
  right: 0;
  margin-top: var(--sp-4);
  padding: var(--sp-6) var(--sp-8);
  /* translucent panel wash (kept literal — no semantic token for the alpha) */
  background: #222e;
  backdrop-filter: blur(8px);
  border: 1px solid var(--tint-3);
  border-radius: var(--radius);
  white-space: nowrap;
  font-size: var(--fs-label);
  z-index: 100;
  pointer-events: none;

  th {
    font-family: var(--font-mono);
    padding: 0 var(--sp-4) var(--sp-2);
    color: var(--text-faint);
    font-weight: var(--fw-strong);
    text-align: right;
    &:first-child {
      text-align: left;
    }
  }

  td {
    font-family: var(--font-mono);
    padding: 0 var(--sp-4);
    &.stream-name {
      color: var(--text-muted);
    }
    &.stream-pub {
      color: var(--text-strong);
      text-align: right;
    }
    &.stream-frames {
      color: var(--text);
      text-align: right;
    }
    &.stream-fps {
      color: var(--ok);
      text-align: right;
    }
    // Telemetry categorical accents (bytes blue / drop-cause dim red / drops-ok
    // dim green) kept literal — a per-column palette, not a semantic role.
    &.stream-bytes {
      color: #8cf;
      text-align: right;
    }
    &.stream-dropped {
      color: var(--danger-text);
      text-align: right;
      &.ok {
        color: #575;
      }
      .drop-cause {
        color: #b77;
        font-size: var(--fs-label);
      }
    }
  }
}
</style>
