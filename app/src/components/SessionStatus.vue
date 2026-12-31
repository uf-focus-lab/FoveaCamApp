<!-- -------------------------------------------------
Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
This source code is licensed under the MIT license.
You may find the full license in project root directory.
--------------------------------------------------- -->
<script setup lang="ts">
import { computed, effectScope, ref, shallowRef, useTemplateRef, watch } from "vue";
import { reopenSession, useSessionStatus } from "@lib/orchestrator/client";
import "@src/ui/native-controls.css";
import UiButton from "@src/ui/UiButton.vue";
import StateGlyph from "./StateGlyph.vue";

const props = defineProps<{ name: string | null | undefined; down?: boolean }>();
const status = shallowRef<ReturnType<typeof useSessionStatus> | null>(null);
const error = computed(() => status.value?.error ?? null);
const closed = ref(false);
/** Less room than this between the title and the icons, and the reason stands in a row under the bar. */
const REASON_PX = 240;
const below = ref(false);
watch(useTemplateRef<HTMLElement>("slot"), (slot, _, onCleanup) => {
  if (!slot) return;
  const observer = new ResizeObserver(([entry]) => { below.value = entry!.contentRect.width < REASON_PX; });
  observer.observe(slot);
  onCleanup(() => observer.disconnect());
});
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
  <div v-if="error" ref="slot" class="slot"></div>
  <div v-if="error" class="notice ui-controls native-controls" :class="{ below, closed }">
    <div class="session-error">
      <UiButton v-if="closed" icon="error" variant="quiet" :title="error" :aria-label="error" :disabled="down" @click="closed = false" />
      <template v-else>
        <StateGlyph state="fault" :title="error" />
        <span class="reason" role="alert" :title="error">{{ error }}</span>
        <UiButton v-if="name && status?.reopen" class="ui-small" icon="refresh" variant="quiet" title="Retry" aria-label="Retry" :disabled="down" @click="reopenSession(name)" />
        <UiButton class="ui-small" icon="close" variant="quiet" title="Close" aria-label="Close" :disabled="down" @click="closed = true" />
      </template>
    </div>
  </div>
</template>

<style scoped>
/* The one app error identity: --danger family, instantly visible (no fade), role="alert".
   Its box never changes under the pointer: the whole reason is its title. */
.slot, .notice { position: absolute; inset: 0; }
.slot { visibility: hidden; }
.notice { display: flex; align-items: center; justify-content: flex-end; padding-inline: var(--sp-12); }
.session-error {
  -webkit-app-region: no-drag;
  display: flex;
  align-items: center;
  gap: var(--sp-4);
  box-sizing: border-box;
  min-inline-size: 0;
  block-size: var(--h-control);
  padding-inline: var(--sp-6) 1px;
  border: 1px solid var(--danger-strong);
  border-radius: var(--radius);
  background: var(--danger-bg);
  color: var(--danger-text);
  font-size: var(--fs-label);
}
.reason { min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.closed .session-error { padding: 0; border: 0; background: none; }
/* Over the page, so nothing on it moves. */
.below:not(.closed) { position: fixed; inset: var(--title-bar-bottom) 0 auto; block-size: var(--h-caption); padding: 0; }
.below:not(.closed) .session-error { flex: 1; block-size: 100%; border-width: 0 0 1px; border-radius: 0; padding-inline: var(--sp-8); }
.below:not(.closed) .reason { flex: 1; }
</style>
