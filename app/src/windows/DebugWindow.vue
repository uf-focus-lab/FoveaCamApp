<!-- -------------------------------------------------
Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
This source code is licensed under the MIT license.
You may find the full license in project root directory.
--------------------------------------------------- -->
<!--
  Debug sub-window: a thin shell that mounts a MODULE-OWNED component
  full-window under the TitleBar (cascade-closes with the opener app). The
  component (resolved by `(kind, session)` via `debug-registry`) owns all its
  own subscriptions — contract, pipes, frames — so this shell stays
  contract-agnostic: it only resolves the loader and hosts it. `session` +
  `kind` ride the URL like a projection window. `kind` (default `debugger`)
  lets one session host both its debugger and its capture-preview window.
-->
<script setup lang="ts">
import { computed, provide, ref, shallowRef, watchEffect, type Component } from "vue";
import { faArrowLeft, faSave } from "@fortawesome/free-solid-svg-icons";
import { FontAwesomeIcon as Icon } from "@fortawesome/vue-fontawesome";
import { isDecoderInspectorWindow } from "@lib/windows";
import { debugWindowChrome, type DebugSaveAction } from "../ui/window-chrome";
import TitleBar from "../components/TitleBar.vue";
import CrashReport from "../components/CrashReport.vue";
import { CRASH_BAR_HEIGHT, crashShown, sessionDown } from "../components/crash-bar";
import { guardDeadSession } from "../components/dead-session";
import "../components/dead-session.css";
import { asDebugKind, debugKindTitle, debugLoaderFor } from "./debug-registry";

const props = defineProps<{ session: string; kind?: string }>();
const titleBarHeight = ref(0);
const kind = computed(() => asDebugKind(props.kind));
const inspector = isDecoderInspectorWindow(props.session, kind.value);
const gallery = kind.value === "gallery" && props.session === "multi-fovea";
/** The gallery reads files, which outlive the session. */
const dead = computed(() => sessionDown.value && !gallery);
const page = ref<HTMLElement | null>(null);
guardDeadSession(page, dead);
function backToApp() {
  window.foveaBridge.openAppWindow(props.session);
}
const save = shallowRef<DebugSaveAction>();
const title = computed(() => save.value?.title?.value || debugKindTitle(kind.value));
if (inspector) {
  provide(debugWindowChrome, {
    registerSave(action) {
      save.value = action;
      return () => { if (save.value === action) save.value = undefined; };
    },
    fitInspector(layout) {
      const chrome = titleBarHeight.value;
      window.foveaBridge?.fitDecoderInspector?.({
        ...layout, height: layout.height + chrome, minimumHeight: layout.minimumHeight + chrome,
      });
    },
  });
}

// Resolve the module component by (kind, session) and lazy-load it (static per
// window — neither the session nor the kind changes once the window is open).
const component = shallowRef<Component | null>(null);
const loader = debugLoaderFor(kind.value, props.session);
watchEffect(async () => {
  if (loader) component.value = (await loader()).default;
});
</script>

<template>
  <!-- Owned sub-window of the app: surface the same orchestrator crash bar. -->
  <CrashReport :top="titleBarHeight" />
  <div ref="page" class="main" :class="{ inspector, 'dead-session': dead }" :aria-disabled="dead || undefined" :style="{ top: titleBarHeight + (crashShown ? CRASH_BAR_HEIGHT : 0) + 'px' }">
    <component :is="component" v-if="component" />
    <div v-else class="notice">
      No {{ kind }} registered for "{{ session }}"
    </div>
  </div>
  <TitleBar
    :title="title"
    :subtitle="inspector || gallery ? undefined : session"
    :hide-connector="inspector || gallery"
    @height="(h) => (titleBarHeight = h)"
  >
    <button v-if="gallery" type="button" class="back" @click="backToApp">
      <Icon :icon="faArrowLeft" /> Back to app
    </button>
    <button v-if="inspector" type="button" class="inspector-save" title="Save frame"
      aria-label="Save frame" aria-keyshortcuts="Control+S Meta+S"
      :disabled="save?.disabled.value ?? true" @click="save?.run()">
      <Icon :icon="faSave" />
    </button>
  </TitleBar>
</template>

<style scoped lang="scss">
.main {
  position: fixed;
  left: 0;
  right: 0;
  bottom: 0;
  overflow: auto;
  * {
    user-select: none;
  }
}

.main.inspector {
  overflow-x: hidden;
  overflow-y: auto;
  scrollbar-gutter: stable;
}

.back {
  display: inline-flex;
  align-items: center;
  gap: var(--sp-6);
  height: var(--h-control);
  padding-inline: var(--sp-8);
  color: inherit;
  font: inherit;
  font-size: var(--fs-body);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--tint-1);
  cursor: pointer;
  &:hover { border-color: var(--text-muted); }
}

.inspector-save {
  display: grid;
  place-items: center;
  inline-size: var(--h-control);
  block-size: var(--h-control);
  padding: 0;
  border: 0;
  border-radius: var(--radius);
  background: transparent;
  color: inherit;
  cursor: pointer;
  &:enabled:hover { background: var(--tint-1); }
  &:focus-visible { outline: 2px solid var(--accent-bright); }
  &:disabled { opacity: .5; cursor: not-allowed; }
  :deep(svg) { block-size: 14px; inline-size: auto; }
}

.notice {
  color: var(--text-faint);
  font-size: var(--fs-title);
  text-align: center;
  padding: var(--sp-12);
}
</style>
