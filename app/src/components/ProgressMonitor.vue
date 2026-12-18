<!-- -------------------------------------------------
Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
This source code is licensed under the MIT license.
You may find the full license in project root directory.
--------------------------------------------------- -->
<!--
  Orchestrator startup progress overlay: app windows blank out during session
  activation / graph building with no indicator. This
  is the reusable, app-agnostic overlay — `AppWindow` hosts one for whatever
  session it hosts, driven by that session's `status.progress` (see
  `@lib/orchestrator/progress`). Presentation only: the host decides when it is
  visible and owns the dismiss state; this emits `close` (the top-right × that
  reveals the partially-loaded app underneath) and renders the step list.
-->
<script setup lang="ts">
import StateGlyph from "./StateGlyph.vue";
import { displayedStepState, type DisplayedStepState, type ProgressItem } from "@lib/orchestrator/progress";
import type { Status } from "@src/ui/status";

const props = defineProps<{ items: ProgressItem[]; error?: string | null }>();
const emit = defineEmits<{ close: [] }>();

const GLYPH: Record<DisplayedStepState, Status | null> = {
  failed: "fault",
  done: "ok",
  active: "pending",
  pending: "idle",
  skipped: null,
};
const stateAt = (index: number): DisplayedStepState =>
  displayedStepState(props.items, index, !!props.error);
</script>

<template>
  <div class="progress-monitor">
    <!-- Top-right override: hidden until the monitor is hovered, revealing the
         partially-loaded app behind (CSS-only reveal). -->
    <button class="dismiss" title="Dismiss (show the app)" @click="emit('close')">
      &times;
    </button>
    <ul class="steps" :role="error ? 'alert' : 'status'">
      <li
        v-for="(item, index) in items"
        :key="item.id"
        :class="['step', stateAt(index)]"
        :title="stateAt(index) === 'failed' ? error ?? undefined : undefined"
      >
        <span class="bullet" aria-hidden="true">
          <StateGlyph v-if="GLYPH[stateAt(index)]" :state="GLYPH[stateAt(index)]!" :size="16" />
        </span>
        <span class="label">{{ item.label }}</span>
      </li>
    </ul>
  </div>
</template>

<style scoped lang="scss">
.progress-monitor {
  position: absolute;
  inset: 0;
  z-index: 20;
  display: flex;
  align-items: center;
  justify-content: center;
  // Dark backdrop consistent with the app's chrome (--bg-chrome at ~80% alpha).
  background: #111c;
  backdrop-filter: blur(2px);
}

.dismiss {
  position: absolute;
  top: 0.75em;
  right: 0.75em;
  width: 2em;
  height: 2em;
  padding: 0;
  border: 1px solid var(--border-muted);
  border-radius: 4px;
  background: var(--bg-app);
  color: var(--text-dim);
  font-size: 1.1em;
  line-height: 1;
  cursor: pointer;
  // Dim resting affordance (prefer dim-resting over invisible)
  // — the escape hatch stays discoverable, intensifying on overlay hover.
  opacity: 0.35;
  transition: opacity 0.15s;

  &:hover {
    background: var(--bg-elevated);
    color: var(--text);
  }
}

.progress-monitor:hover .dismiss {
  opacity: 1;
}

.steps {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 0.75em;
}

.step {
  display: flex;
  align-items: center;
  gap: 0.75ch;
  font-size: 1.05em;
  // Progress vocab: pending (dim) → active (bright) → done (ok green).
  color: var(--text-faint);
  transition: color 0.15s;

  &.active {
    color: var(--text-bright);
  }

  &.done {
    color: var(--ok);
  }

  &.failed {
    color: var(--danger-text);
  }

  &.skipped {
    color: var(--text-faint);
    opacity: 0.5;
  }
}

.bullet {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.4em;
  height: 1.4em;
  flex: none;
}

.label {
  user-select: none;
}
</style>
