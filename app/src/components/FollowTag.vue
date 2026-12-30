<!-- -------------------------------------------------
Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
This source code is licensed under the MIT license.
You may find the full license in project root directory.
--------------------------------------------------- -->
<!-- For an eye that follows by itself: its motion status, and in the same box the button that lets
     it follow again once the output is back. -->
<script setup lang="ts">
import type { StatusView } from "@lib/motion-status";
import UiButton from "@src/ui/UiButton.vue";
import MotionStatusTag from "./MotionStatusTag.vue";
import StateGlyph from "./StateGlyph.vue";

defineProps<{ status: StatusView | null }>();
const emit = defineEmits<{ follow: [] }>();
</script>

<template>
  <span class="follow-tag ui-controls native-controls">
    <template v-if="status?.kind === 'waiting'">
      <StateGlyph class="halt" :class="{ hidden: status.state !== 'fault' }" state="fault" :title="status.title" />
      <UiButton class="follow ui-small" icon="play" :title="`${status.title} · follow the markers with both eyes`" aria-label="Follow the markers" @click="emit('follow')" />
    </template>
    <MotionStatusTag v-else :status="status" />
  </span>
</template>

<style scoped>
.follow-tag { display: inline-flex; align-items: center; flex: none; block-size: var(--h-caption); line-height: var(--h-caption); }
.halt { margin-inline-start: var(--sp-4); }
.hidden { visibility: hidden; }
/* As wide as the word that takes its place. */
.follow-tag > .follow { inline-size: 5ch; min-inline-size: 0; margin-inline: var(--sp-4); border-color: var(--decide); color: var(--decide); }
</style>
