<!-- -------------------------------------------------
Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
This source code is licensed under the MIT license.
You may find the full license in project root directory.
--------------------------------------------------- -->
<!-- The calibration target through the plain TeleCanvas viewer, in millimetres: the fallback where the
     page at /target cannot be opened. Renders nothing in the window, and nothing on the display for a
     spec with a `targetFault`. -->
<script setup lang="ts">
import { computed } from "vue";
import { layoutTarget, targetFault, targetSvg, type TargetSpec } from "@lib/target-pattern";
import RemoteCanvasTeleport from "../RemoteCanvasTeleport.vue";

const props = defineProps<{ spec: TargetSpec }>();
const svg = computed(() => targetFault(props.spec) ? "" : targetSvg(layoutTarget(props.spec), "mm"));
</script>

<template>
  <RemoteCanvasTeleport><g v-html="svg" /></RemoteCanvasTeleport>
</template>
