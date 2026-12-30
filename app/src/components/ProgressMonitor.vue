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
  top: var(--sp-8);
  right: var(--sp-8);
  width: var(--h-control);
  height: var(--h-control);
  padding: 0;
  border: 1px solid var(--border-muted);
  border-radius: var(--radius);
  background: var(--bg-app);
  color: var(--text-dim);
  font-size: var(--fs-title);
  line-height: 1;
  cursor: pointer;
  // Dim resting affordance (prefer dim-resting over invisible)
  // — the escape hatch stays discoverable, intensifying on overlay hover.
  opacity: 0.35;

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
  gap: var(--sp-8);
}

.step {
  display: flex;
  align-items: center;
  gap: var(--sp-4);
  font-size: var(--fs-title);
  // Progress vocab: pending (dim) → active (bright) → done (ok green).
  color: var(--text-faint);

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
  width: 16px;
  height: 16px;
  flex: none;
}

.label {
  user-select: none;
}
</style>
