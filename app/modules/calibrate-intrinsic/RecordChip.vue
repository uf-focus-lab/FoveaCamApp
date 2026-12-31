<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<!-- A captured sample: a double click enlarges it, and the bin in its corner deletes it. -->
<script setup lang="ts">
import { computed, ref } from "vue";
import { makeMat } from "@lib/mat";
import type { Session } from "@lib/orchestrator/client";
import FrameView from "@src/components/FrameView.vue";
import ConfirmPopover from "@src/ui/ConfirmPopover.vue";
import type { CalibrateIntrinsicContract, RecordThumb } from "./contract";

const props = defineProps<{ record: RecordThumb; session: Pick<Session<CalibrateIntrinsicContract>, "call"> }>();
/** The downscaled Mono8 preview. */
const mat = computed(() => makeMat(props.record.data, [props.record.height, props.record.width], 1));

const chip = ref<HTMLElement | null>(null);
const enlarge = () => document.fullscreenElement ? document.exitFullscreen() : chip.value?.requestFullscreen();
</script>

<template>
  <div ref="chip" class="record-chip" title="Double-click to enlarge" @dblclick="enlarge">
    <FrameView flush :info="false" :fullscreen="false" :title="(null as any)" :mat="mat" width="100%" />
    <span class="delete ui-controls ui-small" @dblclick.stop>
      <ConfirmPopover icon="trash" action="Delete sample" danger @confirm="session.call('removeRecord', { id: record.id })" />
    </span>
  </div>
</template>

<style scoped>
.record-chip { position: relative; }
.record-chip:fullscreen { display: grid; align-content: center; background: var(--bg-canvas); }
.delete { position: absolute; inset: var(--sp-2) var(--sp-2) auto auto; border-radius: var(--radius); background: var(--bg-app); opacity: 0; }
.record-chip:hover > .delete, .delete:focus-within { opacity: 1; }
</style>
