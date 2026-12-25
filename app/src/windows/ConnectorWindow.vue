<script setup lang="ts">
import { ref } from "vue";
import TitleBar from "../components/TitleBar.vue";
import ConnectorPanel from "../connector/ConnectorPanel.vue";
import "../ui/native-controls.css";

const titleBarHeight = ref(0);
</script>

<template>
  <main class="connector-log ui-controls native-controls" :style="{ top: titleBarHeight + 'px' }">
    <ConnectorPanel />
  </main>
  <TitleBar title="Connector" hide-connector @height="titleBarHeight = $event" />
</template>

<style scoped>
.connector-log { position: fixed; inset: 0; display: flex; flex-direction: column; }
</style>
