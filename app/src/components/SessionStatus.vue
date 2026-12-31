<!-- -------------------------------------------------
Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
This source code is licensed under the MIT license.
You may find the full license in project root directory.
--------------------------------------------------- -->
<script setup lang="ts">
import { computed, effectScope, ref, shallowRef, useTemplateRef, watch } from "vue";
import { reopenSession, useSessionStatus } from "@lib/orchestrator/client";
import ElementSize from "@lib/element-size";
import "@src/ui/native-controls.css";
import UiButton from "@src/ui/UiButton.vue";
import StateGlyph from "./StateGlyph.vue";

const props = defineProps<{ name: string | null | undefined; down?: boolean }>();
/** The height of its row under the bar, which the page gives it; 0 while it is in the bar. */
const row = defineModel<number>("row", { default: 0 });
const ROW_PX = 20;
const status = shallowRef<ReturnType<typeof useSessionStatus> | null>(null);
const error = computed(() => status.value?.error ?? null);
const closed = ref(false);
/** What stands beside the reason in the bar: its mark, two buttons, and the paddings. */
const BESIDE_PX = 104;
/** Without room for all of it between the title and the icons, the reason stands in a row under the bar. */
const room = new ElementSize(useTemplateRef<HTMLElement>("slot")), reason = new ElementSize(useTemplateRef<HTMLElement>("whole"));
const below = computed(() => room.width > 0 && room.width < reason.width + BESIDE_PX);
watch(error, () => { closed.value = false; });
watch(() => error.value && below.value && !closed.value ? ROW_PX : 0, (height) => { row.value = height; }, { immediate: true });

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
  <div v-if="error" ref="slot" class="slot" aria-hidden="true"><span ref="whole">{{ error }}</span></div>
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
.slot { visibility: hidden; overflow: hidden; font-size: var(--fs-label); white-space: nowrap; }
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
.below:not(.closed) { position: fixed; inset: var(--title-bar-bottom) 0 auto; block-size: var(--h-caption); padding: 0; }
.below:not(.closed) .session-error { flex: 1; block-size: 100%; border-width: 0 0 1px; border-radius: 0; padding-inline: var(--sp-8); }
.below:not(.closed) .reason { flex: 1; }
</style>
