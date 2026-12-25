<!-- -------------------------------------------------
Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
This source code is licensed under the MIT license.
You may find the full license in project root directory.
--------------------------------------------------- -->
<script setup lang="ts">
import { computed, effectScope, shallowRef, watch } from "vue";
import { useSessionStatus } from "@lib/orchestrator/client";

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
  <p v-if="error" class="session-error" role="alert">
    {{ error }}
  </p>
</template>

<style scoped lang="scss">
/* Shares the one app error identity (P2): --danger family, instantly visible
   (no fade), role="alert". */
.session-error {
  /* Above the spin-up progress overlay (z-index 20) so a failed spin-up's reason stays legible. */
  position: relative;
  z-index: 21;
  margin: 0.5em auto;
  max-width: 60ch;
  padding: 0.5em 1ch;
  border-radius: 0.5em;
  background: var(--danger-bg);
  border: 1px solid var(--danger-strong);
  color: var(--danger-text);
  text-align: center;
  font-size: 0.9em;
}
</style>
