<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<!-- Title-bar validity of the calibration stored on the controller; the failing
     role and reason ride the tooltip. -->
<script setup lang="ts">
import { computed } from "vue";
import StateGlyph from "./StateGlyph.vue";
import type { Status } from "../ui/status";
import { controllerSession } from "./controller-session";
import { calibrationTitle } from "./controller-status";

const telemetry = controllerSession().telemetry;
const STATE: Record<typeof telemetry.calibration.state, Status> = {
  unknown: "idle",
  valid: "ok",
  reassigned: "warning",
  invalid: "fault",
};
const state = computed(() => (telemetry.connected ? STATE[telemetry.calibration.state] : "idle"));
const title = computed(() =>
  telemetry.connected ? calibrationTitle(telemetry.calibration, telemetry.store?.pending ?? 0) : "Controller calibration unknown · controller disconnected");
</script>

<template>
  <StateGlyph class="calibration-state" :state="state" :title="title" />
</template>

<style scoped>
.calibration-state { margin-inline: 0.2em; }
</style>
