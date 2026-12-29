<!-- -------------------------------------------------
Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
This source code is licensed under the MIT license.
You may find the full license in project root directory.
--------------------------------------------------- -->
<!-- For an eye that follows by itself: its motion status, and in the same box the button that lets
     it follow again once the output is back. The box keeps its size when it is empty. -->
<script setup lang="ts">
import type { StatusView } from "@lib/motion-status";
import UiIcon from "@src/ui/UiIcon.vue";
import MotionStatusTag from "./MotionStatusTag.vue";
import StateGlyph from "./StateGlyph.vue";

defineProps<{ status: StatusView | null }>();
const emit = defineEmits<{ follow: [] }>();
</script>

<template>
  <span class="follow-tag">
    <template v-if="status?.kind === 'waiting'">
      <StateGlyph class="halt" :class="{ hidden: status.state !== 'fault' }" state="fault" :title="status.title" />
      <button type="button" :title="`${status.title} · follow the markers with both eyes`" aria-label="Follow the markers" @click="emit('follow')">
        <UiIcon name="play" :size="12" />
      </button>
    </template>
    <MotionStatusTag v-else :status="status" />
  </span>
</template>

<style scoped>
.follow-tag { display: inline-flex; align-items: center; flex: none; inline-size: 11ch; block-size: 1.6em; line-height: 1.6em; }
.halt { margin-inline-start: 1ch; }
.hidden { visibility: hidden; }
button {
  display: grid;
  place-items: center;
  flex: 1;
  block-size: 100%;
  margin: 0 1ch 0 .5ch;
  padding: 0;
  border: 1px solid var(--decide);
  border-radius: 4px;
  background: transparent;
  color: var(--decide);
  cursor: pointer;
}
button:hover { background: var(--tint-2); }
button:active { background: transparent; }
button:focus-visible { outline: 2px solid var(--accent-bright); outline-offset: -3px; }
</style>
