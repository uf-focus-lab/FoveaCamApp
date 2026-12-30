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
import StateGlyph from "./StateGlyph.vue";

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
  <div v-if="error" class="notice ui-controls native-controls">
    <div class="session-error" :class="{ closed }">
      <StateGlyph class="narrow" state="fault" :title="error" />
      <UiButton v-if="closed" class="wide" icon="error" variant="quiet" :title="error" :aria-label="error" :disabled="down" @click="closed = false" />
      <span v-else class="reason" role="alert" :title="error">{{ error }}</span>
      <UiButton v-if="name && status?.reopen" class="retry" icon="refresh" variant="quiet" title="Retry" aria-label="Retry" :disabled="down" @click="reopenSession(name)" />
      <UiButton v-if="!closed" class="wide" icon="close" variant="quiet" title="Close" aria-label="Close" :disabled="down" @click="closed = true" />
    </div>
  </div>
</template>

<style scoped lang="scss">
/* Shares the one app error identity (P2): --danger family, instantly visible
   (no fade), role="alert". It keeps to the room the title bar leaves it, and
   its box never changes under the pointer: the whole reason is its title. */
.notice {
  position: absolute;
  inset: 0;
  container-type: inline-size;
  display: flex;
  align-items: center;
  justify-content: flex-end;
}
.session-error {
  -webkit-app-region: no-drag;
  display: flex;
  align-items: center;
  flex: none;
  box-sizing: border-box;
  max-inline-size: calc(100% - 1ch);
  block-size: calc(100% - var(--sp-2));
  margin-inline-end: var(--sp-6);
  padding: 0 var(--sp-4) 0 var(--sp-6);
  border-radius: var(--radius);
  background: var(--danger-bg);
  border: 1px solid var(--danger-strong);
  color: var(--danger-text);
  font-size: var(--fs-label);
  line-height: var(--h-table-row);
}
.reason {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
}
.closed { padding: 0; }
.closed .retry { display: none; }
.narrow { display: none; }

/* No room for the reason: its glyph and Retry. */
@container (max-width: 279px) {
  .session-error { padding: 0 0 0 var(--sp-6); min-inline-size: calc(var(--h-control) + var(--sp-6)); }
  .narrow { display: inline-flex; }
  .wide { display: none; }
  .closed .retry { display: inline-flex; }
  .reason { position: absolute; clip-path: inset(50%); }
}
</style>
