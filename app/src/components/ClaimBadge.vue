<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
  Around every control of claimable state: while a peer controls one of its paths, the slot's
  `claimed` disables the control, and a badge names the peer and takes over.
  spec: docs/spec/orchestration/orchestrator-protocol.md#claims -->
<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { FontAwesomeIcon as Icon } from "@fortawesome/vue-fontawesome";
import { faRobot } from "@fortawesome/free-solid-svg-icons";
import { claimsOn, type Claimable } from "@src/composables/claims";

/** `slider`: the badge stays inside, before the value. */
const props = defineProps<{ session: Claimable; paths: readonly string[]; slider?: boolean }>();
const claim = computed(() => claimsOn(props.session, props.paths));

/** The second click of a double click must not land on the freed control. */
const FREED_MS = 300;
const root = ref<HTMLElement>();
const freed = ref(false);
let taken: { byKeyboard: boolean } | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;

function takeOver(event: MouseEvent) {
  taken = { byKeyboard: event.detail === 0 };
  void props.session.takeOver(claim.value!.paths);
}
watch(claim, (now) => {
  if (now || !taken) return;
  if (taken.byKeyboard) root.value?.querySelector<HTMLElement>("input:not(:disabled), [tabindex='0']")?.focus({ preventScroll: true });
  taken = null;
  freed.value = true;
  clearTimeout(timer);
  timer = setTimeout(() => (freed.value = false), FREED_MS);
}, { flush: "post" });
onBeforeUnmount(() => clearTimeout(timer));
</script>

<template>
  <div ref="root" class="claimable" :class="{ slider, freed }">
    <slot :claimed="!!claim"></slot>
    <button v-if="claim" type="button" class="badge" :title="claim.title" :aria-label="`${claim.title}. Take over`"
      @click.prevent.stop="takeOver">
      <Icon :icon="faRobot" /><span class="action">Take over</span>
    </button>
  </div>
</template>

<style scoped>
.claimable { position: relative; min-inline-size: 0; anchor-scope: --claimed-value; }
.freed > :deep(*) { pointer-events: none; }
.badge {
  position: absolute;
  z-index: 2;
  inset-block-start: calc(-1 * var(--sp-12));
  inset-inline-start: calc(100% - var(--sp-12));
  box-sizing: border-box;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: var(--sp-4);
  block-size: var(--h-row);
  min-inline-size: var(--h-caption);
  padding: 0 var(--sp-2);
  border: 1px solid var(--accent);
  border-radius: var(--sp-12);
  background: var(--bg-elevated);
  color: var(--accent-bright);
  font-family: var(--font-mono);
  font-size: var(--fs-label);
  font-weight: var(--fw-strong);
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
}
.slider > .badge {
  position-anchor: --claimed-value;
  inset-block-start: calc(50% - var(--sp-8));
  inset-inline: auto calc(anchor(left) + var(--sp-6));
}
.badge .action { display: none; }
.badge:is(:hover, :focus-visible) { padding-inline: var(--sp-6) var(--sp-8); color: var(--text); }
.badge:is(:hover, :focus-visible) .action { display: inline; }
.badge:focus-visible { outline: 2px solid var(--accent-bright); outline-offset: 1px; }
</style>
