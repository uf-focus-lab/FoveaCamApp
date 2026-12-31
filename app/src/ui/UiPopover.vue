<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, useTemplateRef, watch } from "vue";
import { placeBelow, type Size } from "./placement";

const props = defineProps<{
  anchor: HTMLElement | null | undefined;
  label: string;
  /** Where it stands in the window, instead of below the anchor. */
  placed?: (panel: Size, viewport: Size) => { left: number; top: number; width?: number };
}>();
const open = defineModel<boolean>("open", { default: false });
const panel = useTemplateRef<HTMLElement>("panel");

watch(() => [props.anchor, panel.value] as const, ([anchor, el]) => {
  if (el && anchor instanceof HTMLButtonElement) {
    anchor.popoverTargetElement = el;
    anchor.setAttribute("aria-haspopup", "dialog");
  }
}, { immediate: true });

function place() {
  const el = panel.value, from = props.anchor?.getBoundingClientRect();
  if (!el || !(props.placed || from)) return;
  el.style.width = "";
  const size = { width: el.offsetWidth, height: el.offsetHeight };
  const viewport = { width: document.documentElement.clientWidth, height: document.documentElement.clientHeight };
  const { left, top, width }: { left: number; top: number; width?: number } = props.placed?.(size, viewport) ?? placeBelow(from!, size, viewport);
  Object.assign(el.style, { left: `${left}px`, top: `${top}px`, width: width ? `${width}px` : "" });
}

watch(open, async (value) => {
  const el = panel.value;
  if (!el || value === el.matches(":popover-open")) return;
  if (value) el.showPopover();
  else el.hidePopover();
});

async function toggled(event: Event) {
  const shown = (event as ToggleEvent).newState === "open";
  open.value = shown;
  props.anchor?.setAttribute("aria-expanded", String(shown));
  if (shown) {
    place();
    await nextTick();
    (panel.value?.querySelector<HTMLElement>("[autofocus], button:not(:disabled), input, select, textarea, [tabindex]") ?? panel.value)?.focus();
  } else if (!document.activeElement || document.activeElement === document.body || panel.value?.contains(document.activeElement)) {
    props.anchor?.focus({ preventScroll: true });
  }
}

onMounted(() => addEventListener("resize", place));
onBeforeUnmount(() => removeEventListener("resize", place));
</script>

<template>
  <div ref="panel" popover="auto" class="ui-popover" role="dialog" :aria-label="label" tabindex="-1" @toggle="toggled">
    <slot />
  </div>
</template>

<style scoped>
.ui-popover {
  position: fixed;
  inset: auto;
  margin: 0;
  padding: var(--sp-8);
  border: 1px solid var(--ui-divider, var(--border-strong));
  border-radius: var(--radius);
  --surface: var(--ui-panel, var(--bg-panel-alt));
  background: var(--surface);
  color: var(--ui-text, var(--text));
  box-shadow: 0 6px 18px var(--shadow, #0008);
}
.ui-popover:focus-visible { outline: none; }
</style>
