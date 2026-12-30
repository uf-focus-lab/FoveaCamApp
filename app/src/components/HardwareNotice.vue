<!-- -------------------------------------------------
Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
This source code is licensed under the MIT license.
You may find the full license in project root directory.
--------------------------------------------------- -->
<!-- Stands in every title bar while the rig could not be confirmed disarmed.
     spec: docs/spec/application/windows.md#not-disarmed -->
<script setup lang="ts">
import { alarmTitle } from "@lib/hardware-alarm";
import StateGlyph from "./StateGlyph.vue";
import { useHardwareAlarm } from "./use-hardware-alarm";

const alarm = useHardwareAlarm();
</script>

<template>
  <span v-if="alarm" class="hardware-notice" role="alert" :title="alarmTitle(alarm)">
    <StateGlyph state="fault" />Not disarmed
  </span>
</template>

<style scoped>
.hardware-notice {
  display: inline-flex; align-items: center; gap: var(--sp-4); flex: none; block-size: var(--h-control); padding-inline: var(--sp-4);
  color: var(--danger-text); font-size: var(--fs-body); white-space: nowrap; -webkit-app-region: no-drag;
}
</style>
