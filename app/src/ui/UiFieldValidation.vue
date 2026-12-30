<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import UiIcon from './UiIcon.vue';

const props = defineProps<{ id: string; message?: string; invalid?: boolean }>();
const marker = ref<HTMLElement>();
const bubble = ref<HTMLElement>();
let field: HTMLElement | null = null;
let observer: IntersectionObserver | undefined;
let visible = true;
let dismissed = false;

function place() {
  if (!field || !bubble.value?.matches(':popover-open')) return;
  const bounds = field.getBoundingClientRect();
  const { offsetWidth, offsetHeight } = bubble.value;
  const viewport = document.documentElement;
  const x = Math.max(4, Math.min(bounds.left, viewport.clientWidth - offsetWidth - 4));
  const y = bounds.bottom + offsetHeight + 7 <= viewport.clientHeight
    ? bounds.bottom + 3
    : Math.max(4, bounds.top - offsetHeight - 3);
  Object.assign(bubble.value.style, { left: `${x}px`, top: `${y}px` });
}

function sync() {
  const tip = bubble.value;
  if (!field || !tip?.showPopover) return;
  const open = tip.matches(':popover-open');
  const show = !!(props.invalid && props.message && visible && !dismissed && field.matches(':hover, :focus-within'));
  if (show && !open) tip.showPopover();
  if (!show && open) tip.hidePopover();
  if (show) place();
}

function enter() {
  dismissed = false;
  sync();
}

function focus(event: FocusEvent) {
  if (!field?.contains(event.relatedTarget as Node | null)) enter();
}

function dismiss(event: KeyboardEvent) {
  if (event.key !== 'Escape' || !bubble.value?.matches(':popover-open')) return;
  dismissed = true;
  sync();
  event.stopPropagation();
}

watch(() => [props.invalid, props.message], sync, { flush: 'post' });

onMounted(() => {
  field = marker.value?.parentElement ?? null;
  field?.addEventListener('mouseenter', enter);
  field?.addEventListener('mouseleave', sync);
  field?.addEventListener('focusin', focus);
  field?.addEventListener('focusout', syncAfterFocus);
  field?.addEventListener('keydown', dismiss);
  if (field) {
    observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      sync();
    });
    observer.observe(field);
  }
  window.addEventListener('resize', place);
  window.addEventListener('scroll', place, true);
});

function syncAfterFocus() { queueMicrotask(sync); }

onBeforeUnmount(() => {
  field?.removeEventListener('mouseenter', enter);
  field?.removeEventListener('mouseleave', sync);
  field?.removeEventListener('focusin', focus);
  field?.removeEventListener('focusout', syncAfterFocus);
  field?.removeEventListener('keydown', dismiss);
  observer?.disconnect();
  window.removeEventListener('resize', place);
  window.removeEventListener('scroll', place, true);
});
</script>

<template>
  <span ref="marker" class="ui-field-validation">
    <UiIcon v-if="invalid" name="warning" :size="12" />
    <span :id="id" class="field-announcement" role="alert">{{ message }}</span>
    <span ref="bubble" class="field-message" popover="manual" aria-hidden="true">{{ message }}</span>
  </span>
</template>

<style scoped>
.ui-field-validation { flex: 0 0 12px; display: grid; place-items: center; color: var(--ui-danger); }
.field-announcement {
  position: absolute;
  inline-size: 1px;
  block-size: 1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}
.field-message {
  position: fixed;
  inset: auto;
  margin: 0;
  inline-size: max-content;
  max-inline-size: min(230px, calc(100vw - 8px));
  padding: var(--sp-4) var(--sp-6);
  border: 1px solid var(--ui-divider);
  border-radius: var(--ui-radius);
  background: var(--ui-panel);
  color: var(--ui-danger);
  font-size: var(--fs-label);
  line-height: 1.35;
  overflow-wrap: anywhere;
  pointer-events: none;
}
</style>
