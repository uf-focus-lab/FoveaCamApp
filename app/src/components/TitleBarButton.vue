<script setup lang="ts">
import { computed } from "vue";
import UiIcon from "@src/ui/UiIcon.vue";

const props = withDefaults(defineProps<{
  icon: string;
  /** The action; the button's only label. */
  title: string;
  state?: "idle" | "active" | "pending" | "warning" | "error";
  /** A count shown on the icon, such as unread errors. */
  badge?: number;
  /** Set while the action is temporarily unavailable; shown in the tooltip. */
  disabledReason?: string;
}>(), { state: "idle" });
const emit = defineEmits<{ click: [MouseEvent] }>();

const tooltip = computed(() => (props.disabledReason ? `${props.title} · ${props.disabledReason}` : props.title));
</script>

<template>
  <button type="button" class="title-bar-button" :class="state" :title="tooltip" :aria-label="title"
    :aria-pressed="state === 'active' || undefined" :aria-busy="state === 'pending' || undefined"
    :aria-disabled="!!disabledReason || undefined" @click="!disabledReason && emit('click', $event)">
    <span v-if="state === 'pending'" class="spinner" aria-hidden="true"></span>
    <UiIcon v-else :name="icon" :size="16" />
    <slot />
    <span v-if="badge" class="badge">{{ badge > 99 ? "99+" : badge }}</span>
  </button>
</template>

<style scoped>
.title-bar-button {
  position: relative;
  display: inline-grid;
  place-items: center;
  flex: none;
  inline-size: var(--h-control);
  block-size: var(--h-control);
  margin: 0;
  padding: 0;
  border: 0;
  border-radius: var(--radius);
  background: none;
  color: var(--text);
  font: inherit;
  cursor: pointer;
  -webkit-app-region: no-drag;
}
.title-bar-button:hover:not([aria-disabled="true"]) { background: var(--tint-2); }
.title-bar-button[aria-expanded="true"] { background: var(--tint-2); }
.title-bar-button:active:not([aria-disabled="true"]) { background: var(--tint-3); }
.title-bar-button:focus-visible { outline: 2px solid var(--accent-bright); outline-offset: 1px; }
.title-bar-button.active { color: var(--accent-bright); }
.title-bar-button.error { color: var(--danger-text); }
.title-bar-button.warning { color: var(--warn); }
.title-bar-button.pending { cursor: progress; }
.title-bar-button[aria-disabled="true"] { opacity: .4; cursor: not-allowed; }
.spinner {
  inline-size: 12px; block-size: 12px; border-radius: 50%;
  border: 1.5px solid currentColor; border-right-color: transparent; animation: spin .7s linear infinite;
}
@keyframes spin { to { transform: rotate(1turn); } }
@media (prefers-reduced-motion: reduce) { .spinner { animation: none; } }
.badge {
  position: absolute;
  inset: calc(-1 * var(--sp-2)) calc(-1 * var(--sp-4)) auto auto;
  min-inline-size: 12px;
  padding: 0 var(--sp-2);
  border-radius: var(--radius);
  background: var(--danger);
  color: white;
  font: var(--fw-strong) var(--fs-label)/1.2 var(--font-mono);
  text-align: center;
  pointer-events: none;
}
.warning .badge { background: var(--warn); color: var(--bg-chrome); }
</style>
