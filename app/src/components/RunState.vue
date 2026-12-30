<script setup lang="ts">
import { computed } from "vue";
import UiIcon from "@src/ui/UiIcon.vue";
import { RUN, type RunPhase } from "@src/ui/status";

const props = defineProps<{
  state: RunPhase;
  /** What runs, for the tooltip: "Start {subject}". */
  subject: string;
  /** Why the state is what it is; shown as the tooltip. */
  reason?: string;
}>();
const emit = defineEmits<{ toggle: [] }>();

const look = computed(() => RUN[props.state]);
const verb = { start: "Start", stop: "Stop", retry: "Retry" } as const;
const title = computed(() => {
  const action = look.value.action ? `${verb[look.value.action]} ${props.subject}` : "";
  return [action, props.reason].filter(Boolean).join(" · ") || props.subject;
});
</script>

<template>
  <button type="button" class="run-state" :class="state" :style="{ color: look.tone }" :title="title"
    :aria-label="title" :disabled="!look.action" :aria-busy="state === 'starting' || undefined"
    @click="emit('toggle')">
    <UiIcon v-if="look.icon" :name="look.icon" :size="16" />
    <span v-else class="spinner" aria-hidden="true"></span>
  </button>
</template>

<style scoped>
.run-state {
  display: inline-grid; place-items: center; flex: none;
  inline-size: var(--h-control); block-size: var(--h-control); padding: 0;
  border: 0; border-radius: var(--radius); background: transparent; font: inherit; cursor: pointer;
}
.run-state:not(:disabled):hover { background: var(--tint-2); }
.run-state:not(:disabled):active { background: var(--tint-3); }
.run-state:disabled { cursor: default; }
.run-state.starting { cursor: progress; }
.run-state:focus-visible { outline: 2px solid var(--accent-bright); outline-offset: 1px; }
.spinner {
  inline-size: 12px; block-size: 12px; border-radius: 50%;
  border: 1.5px solid currentColor; border-right-color: transparent; animation: spin .7s linear infinite;
}
@keyframes spin { to { transform: rotate(1turn); } }
@media (prefers-reduced-motion: reduce) { .spinner { animation: none; } }
</style>
