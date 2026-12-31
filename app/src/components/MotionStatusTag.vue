<!-- -------------------------------------------------
Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
This source code is licensed under the MIT license.
You may find the full license in project root directory.
--------------------------------------------------- -->
<!-- A motion status in a stream's title row: glyph and name, detail in the tooltip. -->
<script setup lang="ts">
import type { StatusView } from "@lib/motion-status";
import { STATUS_TONE } from "@src/ui/status";
import StateGlyph from "./StateGlyph.vue";

defineProps<{ status: Pick<StatusView, "state" | "text" | "title"> & { icon?: string } | null }>();
</script>

<template>
  <span v-if="status" class="motion-status-tag" :style="{ color: STATUS_TONE[status.state] }" :title="status.title">
    <StateGlyph :state="status.state" :icon="status.icon" :title="status.title" /><span class="word">{{ status.text }}</span>
  </span>
</template>

<style scoped>
.motion-status-tag { display: inline-flex; align-items: center; gap: var(--sp-4); min-inline-size: 0; margin-left: var(--sp-4); white-space: nowrap; }
.word { min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; }
</style>
