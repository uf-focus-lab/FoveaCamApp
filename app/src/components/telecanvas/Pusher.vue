<!-- -------------------------------------------------
Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
This source code is licensed under the MIT license.
You may find the full license in project root directory.
--------------------------------------------------- -->
<!-- Hands this window's canvas to main, which sends the newest one to the display. Renders nothing. -->
<script setup lang="ts">
import { watch } from "vue";
import { content } from "./registry";

watch(content, svg => window.foveaBridge.pushTeleCanvas(svg), { immediate: true });
</script>

<template>
  <!-- renders nothing -->
</template>
