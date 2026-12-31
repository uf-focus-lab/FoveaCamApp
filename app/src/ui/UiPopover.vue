<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, useTemplateRef, watch } from "vue";
import { placeBelow } from "./placement";

const props = defineProps<{
  anchor: HTMLElement | null | undefined;
  label: string;
  /** Opens here, in window coordinates, instead of below the anchor. */
  at?: { x: number; y: number };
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
  const el = panel.value, { anchor, at } = props;
  const from = at ? { left: at.x, top: at.y, right: at.x, bottom: at.y } : anchor?.getBoundingClientRect();
  if (!el || !from) return;
  const { left, top } = placeBelow(from, { width: el.offsetWidth, height: el.offsetHeight },
    { width: document.documentElement.clientWidth, height: document.documentElement.clientHeight }, at ? 0 : undefined);
  Object.assign(el.style, { left: `${left}px`, top: `${top}px` });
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
  background: var(--ui-panel, var(--bg-panel-alt));
  color: var(--ui-text, var(--text));
  box-shadow: 0 6px 18px var(--shadow, #0008);
}
.ui-popover:focus-visible { outline: none; }
</style>
