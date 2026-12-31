<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<!-- Title-bar validity of the calibration stored on the controller and the
     records waiting to be written. -->
<script setup lang="ts">
import { computed } from "vue";
import { FontAwesomeIcon as Icon } from "@fortawesome/vue-fontawesome";
import { faRulerCombined } from "@fortawesome/free-solid-svg-icons";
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
  <span class="calibration-state" :title="status.title">
    <Icon :icon="faRulerCombined" class="ruler" />
    <StateGlyph class="state" :state="status.state" :title="status.title" :size="10" />
    <PendingWrites :count="pending" />
  </span>
</template>

<style scoped>
.calibration-state { display: inline-flex; align-items: center; justify-content: center; position: relative; inline-size: var(--h-control); block-size: var(--h-control); }
.ruler { block-size: var(--h-table-row); }
.state { position: absolute; inset: auto 0 0 auto; border-radius: 50%; background: var(--bg-chrome); }
/* Its count hangs on the corner, as the tray's does, so the pitch of the bar stays. */
.calibration-state > .pending-writes { position: absolute; inset: calc(-1 * var(--sp-2)) calc(-1 * var(--sp-4)) auto auto; min-inline-size: 0; }
.pending-writes > :deep(.mark) { display: none; }
</style>
