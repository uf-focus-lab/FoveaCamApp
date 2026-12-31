<!-- ---------------------------------------------------------
 * Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
 * This source code is licensed under the MIT license.
 * You may find the full license in project root directory.
 --------------------------------------------------------- -->

<!-- Snapshot-export result popup, raised through the shared title-bar
     overlay mechanism (overlay.ts / TitleBar's overlay pane — the same
     surface the recorder's RecordControls uses). TitleBar mounts overlay
     components without props, so the result rides in a module-scope ref
     set by ProfilerWindow right before it raises the overlay (the exact
     pattern RecordControls uses with `current_recording`). -->

<script lang="ts">
import { ref } from "vue";
export type SnapshotResult = { path: string } | { error: string };
export const snapshotResult = ref<SnapshotResult | null>(null);
</script>

<script setup lang="ts">
import { computed } from "vue";
import UiButton from "../ui/UiButton.vue";
import "../ui/native-controls.css";

const emit = defineEmits(["exit"]);

const path = computed(() => {
  const r = snapshotResult.value;
  return r && "path" in r ? r.path : null;
});
const error = computed(() => {
  const r = snapshotResult.value;
  return r && "error" in r ? r.error : null;
});

function reveal(): void {
  if (path.value) void window.foveaBridge.revealPerfSnapshot(path.value);
  emit("exit");
}
</script>

<template>
  <div class="snapshot-popup ui-controls native-controls">
    <template v-if="path">
      <div class="title">Snapshot exported</div>
      <div class="path-row">{{ path }}</div>
      <div class="buttons">
        <UiButton icon="folder" variant="primary" @click="reveal">Reveal in Finder</UiButton>
        <UiButton @click="emit('exit')">Close</UiButton>
      </div>
    </template>
    <template v-else>
      <div class="title error">
        <StateGlyph state="fault" /> Snapshot export failed
      </div>
      <div class="path-row error">{{ error ?? "unknown error" }}</div>
      <div class="buttons">
        <UiButton @click="emit('exit')">Close</UiButton>
      </div>
    </template>
  </div>
</template>

<style scoped lang="scss">
.snapshot-popup {
  position: absolute;
  top: var(--sp-8);
  right: var(--sp-8);
  min-width: 50ch;
  max-width: 100ch;
  /* translucent panel wash (kept literal — alpha on --bg-app) */
  background: #222e;
  backdrop-filter: blur(12px);
  border: 1px solid var(--tint-3);
  border-radius: var(--radius);
  padding: var(--sp-8) var(--sp-12);
  display: flex;
  flex-direction: column;
  gap: var(--sp-8);
  font-size: var(--fs-label);
}

.title {
  color: var(--text-muted);
  font-weight: var(--fw-strong);
  font-size: var(--fs-label);
  display: flex;
  align-items: center;
  gap: var(--sp-4);
  &.error {
    color: var(--danger-text);
  }
}

.path-row {
  border: 1px solid var(--tint-3);
  border-radius: var(--radius);
  background-color: var(--tint-1);
  padding: var(--sp-4) var(--sp-6);
  font-family: var(--font-mono);
  color: var(--text);
  word-break: break-all;
  user-select: text; // copyable
  // Invalid: single --danger signal (P2c — dropped the yellow double-signal).
  &.error {
    color: var(--danger-text);
  }
}

.buttons {
  display: flex;
  gap: var(--sp-8);
  justify-content: flex-end;
}

</style>
