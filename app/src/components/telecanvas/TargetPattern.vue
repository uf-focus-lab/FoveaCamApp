<!-- -------------------------------------------------
Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
This source code is licensed under the MIT license.
You may find the full license in project root directory.
--------------------------------------------------- -->
<!-- The calibration target on the remote display; renders nothing in the window. -->
<script setup lang="ts">
import { computed } from "vue";
import { layoutTarget, targetSvg, type TargetSpec } from "@lib/target-pattern";
import RemoteCanvasTeleport from "../RemoteCanvasTeleport.vue";

const props = defineProps<{ spec: TargetSpec }>();
const svg = computed(() => targetSvg(layoutTarget(props.spec), "mm"));
</script>

<template>
  <RemoteCanvasTeleport><g v-html="svg" /></RemoteCanvasTeleport>
</template>
