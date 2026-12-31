<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<!-- Title-bar validity of the calibration stored on the controller and the
     records waiting to be written. -->
<script setup lang="ts">
import { computed } from "vue";
import { orchestratorDown } from "@lib/orchestrator/client";
import StateGlyph from "./StateGlyph.vue";
import PendingWrites from "./PendingWrites.vue";
import { controllerSession, usePendingWrites } from "./controller-session";
import { calibrationStatus } from "./controller-status";

const telemetry = controllerSession().telemetry;
const status = computed(() => calibrationStatus(telemetry, orchestratorDown.value !== null));
const pending = usePendingWrites();
</script>

<template>
  <span class="calibration-state">
    <StateGlyph :state="status.state" :title="status.title" />
    <PendingWrites :count="pending" />
  </span>
</template>

<style scoped>
.calibration-state { display: inline-flex; align-items: center; justify-content: center; gap: var(--sp-2); min-inline-size: var(--h-control); }
</style>
