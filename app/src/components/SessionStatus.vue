<!-- -------------------------------------------------
Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
This source code is licensed under the MIT license.
You may find the full license in project root directory.
--------------------------------------------------- -->
<script setup lang="ts">
import { computed, effectScope, ref, shallowRef, watch } from "vue";
import { reopenSession, useSessionStatus } from "@lib/orchestrator/client";
import "@src/ui/native-controls.css";
import UiButton from "@src/ui/UiButton.vue";

const props = defineProps<{ name: string | null | undefined }>();
const status = shallowRef<ReturnType<typeof useSessionStatus> | null>(null);
const error = computed(() => status.value?.error ?? null);
const closed = ref(false);
watch(error, () => { closed.value = false; });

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
  <div v-if="error" class="session-error ui-controls native-controls" :class="{ closed }">
    <UiButton v-if="closed" icon="error" variant="quiet" :title="error" :aria-label="error" @click="closed = false" />
    <template v-else>
      <span role="alert">{{ error }}</span>
      <div class="actions">
        <UiButton v-if="name && status?.reopen" icon="refresh" variant="quiet" title="Retry" aria-label="Retry" @click="reopenSession(name)" />
        <UiButton icon="close" variant="quiet" title="Close" aria-label="Close" @click="closed = true" />
      </div>
    </template>
  </div>
</template>

<style scoped lang="scss">
/* Shares the one app error identity (P2): --danger family, instantly visible
   (no fade), role="alert". */
.session-error {
  /* Above the spin-up progress overlay (z-index 20) so a failed spin-up's reason stays legible. */
  position: absolute;
  z-index: 21;
  /* Over the page, which stays where it is. */
  inset: 0.5em 0 auto;
  margin-inline: auto;
  inline-size: fit-content;
  max-width: calc(60ch + 96px);
  padding: 0.5em calc(48px + 1ch);
  border-radius: 0.5em;
  background: var(--danger-bg);
  border: 1px solid var(--danger-strong);
  color: var(--danger-text);
  text-align: center;
  font-size: 0.9em;
}

/* Its glyph alone, which opens it again. */
.closed {
  margin-inline: auto 0.5em;
  padding: 0;
}

/* Out of the flow: the reason stays where it is, with Retry or without. */
.actions {
  position: absolute;
  inset-block: 0;
  inset-inline-end: 0.5ch;
  display: flex;
  align-items: center;
}
</style>
