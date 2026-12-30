<!-- The Connector window: a popup under the plug that opened it. Main closes it when it loses the focus, unless pinned.
     spec: docs/spec/application/shared-ui.md#connector -->
<script setup lang="ts">
import { onUnmounted, ref } from "vue";
import TitleBar from "../components/TitleBar.vue";
import ConnectorPanel from "../connector/ConnectorPanel.vue";
import UiButton from "../ui/UiButton.vue";
import "../ui/native-controls.css";

const titleBarHeight = ref(0);
const pinned = ref(false);
function togglePinned() {
  pinned.value = !pinned.value;
  window.foveaBridge.setWindowPinned(pinned.value);
}
const close = () => window.close();

/** A field takes Escape for its own edit first. */
function onKeydown(event: KeyboardEvent) {
  if (event.key !== "Escape" || event.defaultPrevented) return;
  if (event.target instanceof HTMLInputElement) event.target.blur();
  else if (!pinned.value) close();
}
window.addEventListener("keydown", onKeydown);
onUnmounted(() => window.removeEventListener("keydown", onKeydown));
</script>

<template>
  <main class="connector-window ui-controls native-controls" :style="{ top: titleBarHeight + 'px' }">
    <ConnectorPanel />
  </main>
  <TitleBar title="Connector" hide-connector @height="titleBarHeight = $event">
    <span class="acts ui-controls native-controls">
      <UiButton variant="quiet" icon="pin" :pressed="pinned" :title="pinned ? 'Unpin: closes when another window is used' : 'Pin: stays open and on top'"
        aria-label="Pin window" @click="togglePinned" />
      <UiButton variant="quiet" icon="close" title="Close" aria-label="Close" @click="close" />
    </span>
  </TitleBar>
</template>

<style scoped>
.connector-window { position: fixed; inset: 0; display: flex; flex-direction: column; }
.acts { display: inline-flex; gap: var(--sp-2); font-size: var(--fs-body); }
</style>
