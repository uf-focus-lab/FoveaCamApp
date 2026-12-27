<!-- -------------------------------------------------
Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
This source code is licensed under the MIT license.
You may find the full license in project root directory.
--------------------------------------------------- -->
<script setup lang="ts">
import { computed, effectScope, shallowRef, watch } from "vue";
import { reopenSession, useSessionStatus } from "@lib/orchestrator/client";
import { FontAwesomeIcon as Icon } from "@fortawesome/vue-fontawesome";
import { faArrowsRotate } from "../windows/icons";

const props = defineProps<{ name: string | null | undefined }>();
const status = shallowRef<ReturnType<typeof useSessionStatus> | null>(null);
const error = computed(() => status.value?.error ?? null);

watch(
  () => props.name,
  (name, _old, onCleanup) => {
    const scope = effectScope();
    onCleanup(() => scope.stop());
    status.value = name ? scope.run(() => useSessionStatus(name))! : null;
  },
  { immediate: true },
);
</script>

<template>
  <div v-if="error" class="session-error">
    <span role="alert">{{ error }}</span>
    <button v-if="name && status?.reopen" type="button" class="retry" title="Retry" aria-label="Retry" @click="reopenSession(name)">
      <Icon :icon="faArrowsRotate" />
    </button>
  </div>
</template>

<style scoped lang="scss">
/* Shares the one app error identity (P2): --danger family, instantly visible
   (no fade), role="alert". */
.session-error {
  /* Above the spin-up progress overlay (z-index 20) so a failed spin-up's reason stays legible. */
  position: relative;
  z-index: 21;
  margin: 0.5em auto;
  max-width: calc(60ch + 48px);
  padding: 0.5em calc(24px + 1ch);
  border-radius: 0.5em;
  background: var(--danger-bg);
  border: 1px solid var(--danger-strong);
  color: var(--danger-text);
  text-align: center;
  font-size: 0.9em;
}

/* Out of the flow: the reason stays where it is, with the button or without. */
.retry {
  position: absolute;
  inset-block: 0;
  inset-inline-end: 0.5ch;
  margin-block: auto;
  display: inline-grid;
  place-items: center;
  inline-size: 24px;
  block-size: 24px;
  padding: 0;
  border: none;
  border-radius: 4px;
  background: none;
  color: inherit;
  cursor: pointer;

  &:hover {
    background: var(--tint-1);
  }

  &:focus-visible {
    outline: 2px solid var(--accent-bright);
    outline-offset: 1px;
  }
}
</style>
