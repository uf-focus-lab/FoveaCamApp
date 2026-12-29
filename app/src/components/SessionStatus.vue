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

const props = defineProps<{ name: string | null | undefined; down?: boolean }>();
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
    <UiButton v-if="closed" icon="error" variant="quiet" :title="error" :aria-label="error" :disabled="down" @click="closed = false" />
    <template v-else>
      <span class="reason" role="alert" :title="error">{{ error }}</span>
      <div class="actions">
        <UiButton v-if="name && status?.reopen" icon="refresh" variant="quiet" title="Retry" aria-label="Retry" :disabled="down" @click="reopenSession(name)" />
        <UiButton icon="close" variant="quiet" title="Close" aria-label="Close" :disabled="down" @click="closed = true" />
      </div>
    </template>
  </div>
</template>

<style scoped lang="scss">
/* Shares the one app error identity (P2): --danger family, instantly visible
   (no fade), role="alert". In the title bar, over no control or picture; a
   reason longer than two lines opens under the pointer. */
.session-error {
  -webkit-app-region: no-drag;
  position: absolute;
  inset: 2px 1ch auto auto;
  inline-size: max-content;
  /* In a narrow window over the app's name, never over the home button. */
  max-inline-size: max(100% - 2ch, 280px);
  min-block-size: 28px;
  display: grid;
  align-items: center;
  padding: 0 52px 0 1ch;
  border-radius: 4px;
  background: var(--danger-bg);
  border: 1px solid var(--danger-strong);
  color: var(--danger-text);
  font-size: 11px;
  line-height: 13px;
  --ui-control-height: 22px;
}
.reason {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
}
.session-error:is(:hover, :focus-within) .reason { -webkit-line-clamp: none; }

/* Its glyph alone, where the bar was, which opens it again. */
.closed {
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
