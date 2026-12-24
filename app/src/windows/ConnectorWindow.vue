<script setup lang="ts">
import { ref } from "vue";
import TitleBar from "../components/TitleBar.vue";
import OperationLog from "../connector/OperationLog.vue";
import "../ui/native-controls.css";

const titleBarHeight = ref(0);
</script>

<template>
  <main class="connector-log ui-controls native-controls" :style="{ top: titleBarHeight + 'px' }">
    <OperationLog />
  </main>
  <TitleBar title="Connector" @height="titleBarHeight = $event" />
</template>

<style scoped>
.connector-log { position: fixed; inset: 0; display: flex; flex-direction: column; }
</style>
