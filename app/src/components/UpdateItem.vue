<script setup lang="ts">
import { onUnmounted, shallowRef } from "vue";
import type { AvailableUpdate } from "@lib/update-check";
import TitleBarButton from "./TitleBarButton.vue";

const update = shallowRef<AvailableUpdate | null>(null);
const bridge = window.foveaBridge;
let pushed = false;
onUnmounted(bridge.onUpdateAvailable(next => { pushed = true; update.value = next; }));
void bridge.getAvailableUpdate().then(first => { if (!pushed) update.value = first; });
</script>

<template>
  <TitleBarButton v-if="update" icon="update" class="update-item" :title="`v${update.version} available`"
    @click="bridge.openUpdatePage()" />
</template>

<style scoped>
.update-item.title-bar-button { color: var(--accent-bright); }
</style>
