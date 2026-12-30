<!-- -------------------------------------------------
Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
This source code is licensed under the MIT license.
You may find the full license in project root directory.
--------------------------------------------------- -->
<!--
  TeleCanvas window body (async; mounted under TeleCanvasWindow's <Suspense>): a preview. The
  settings and the display's state are in the Settings window. In host mode the preview subscribes to the app's own server and shows
  what a display shows; otherwise it mirrors this window's own providers (none: the splash).
-->
<script setup lang="ts">
import "@src/ui/native-controls.css";
import { computed, onMounted, onUnmounted, ref, shallowRef, watch } from "vue";
import { mountView, type ViewHandle } from "telecanvas/view";
import { IDLE_TELECANVAS_STATUS, type TeleCanvasStatus } from "@lib/telecanvas";
import { content } from "../components/telecanvas/registry";
import UiButton from "../ui/UiButton.vue";

const status = shallowRef<TeleCanvasStatus>(IDLE_TELECANVAS_STATUS);
let disposeStatus: (() => void) | null = null;
onMounted(async () => {
  disposeStatus = window.foveaBridge.onTeleCanvasStatus((s) => (status.value = s));
  status.value = await window.foveaBridge.getTeleCanvasStatus().catch(() => status.value);
});

/** 480 x 270 mm is the viewBox the app windows draw for, so the 16:9 box shows it whole. */
const hostUrl = computed(() => status.value.mode === "host" && status.value.listening ? `http://127.0.0.1:${status.value.port}/` : null);
const line = computed(() => status.value.error ?? (status.value.urls.join("  ") || "Server off"));
const openSettings = () => window.foveaBridge.openConfigWindow();
const previewBox = ref<HTMLElement | null>(null);
let view: ViewHandle | null = null;
watch(
  () => [hostUrl.value, previewBox.value] as const,
  ([src, el]) => {
    if (src && el) {
      if (view) view.update({ src });
      else view = mountView(el, { src, width: 480, height: 270 });
    } else {
      view?.unmount();
      view = null;
    }
  },
  { immediate: true },
);
onUnmounted(() => {
  view?.unmount();
  view = null;
  disposeStatus?.();
});
</script>

<template>
  <div class="scroll ui-controls native-controls">
    <div class="preview" ref="previewBox" title="What the app's own server shows; otherwise the splash">
      <svg v-if="!hostUrl" viewBox="-240 -135 480 270" v-html="content"></svg>
    </div>
    <footer>
      <span :class="{ fault: status.error }" :title="line">{{ line }}</span>
      <UiButton icon="sliders" title="TeleCanvas settings" @click="openSettings">Settings</UiButton>
    </footer>
  </div>
</template>

<style scoped lang="scss">
.scroll {
  height: 100%;
  overflow-y: auto;
  padding: var(--sp-12) var(--sp-12) var(--sp-12);
  display: flex;
  flex-direction: column;
  gap: var(--sp-12);
}

footer {
  display: flex;
  align-items: center;
  gap: var(--sp-12);
  font-size: var(--fs-body);

  span {
    flex: 1;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-family: var(--ui-mono);
    color: var(--text-dim);
  }
  .fault { color: var(--danger-text); }
}

.preview {
  width: 100%;
  aspect-ratio: 16 / 9;
  background-color: var(--bg-canvas);
  border: 2px solid var(--border-muted);
  border-radius: var(--radius);
  overflow: hidden;
  // Both the Vue-owned mirror svg and the mountView-appended svg fill the box.
  :deep(svg) {
    display: block;
    width: 100%;
    height: 100%;
  }
  :deep(text) {
    fill: white;
    dominant-baseline: middle;
    text-anchor: middle;
  }
}
</style>
