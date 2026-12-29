<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<!-- A captured sample: a click on its picture, small or enlarged, asks before it deletes. -->
<script setup lang="ts">
import { computed } from "vue";
import { makeMat } from "@lib/mat";
import type { Session } from "@lib/orchestrator/client";
import FrameView from "@src/components/FrameView.vue";
import ConfirmPopover from "@src/ui/ConfirmPopover.vue";
import type { CalibrateIntrinsicContract, RecordThumb } from "./contract";

const props = defineProps<{ record: RecordThumb; session: Pick<Session<CalibrateIntrinsicContract>, "call"> }>();
/** The downscaled Mono8 preview. */
const mat = computed(() => makeMat(props.record.data, [props.record.height, props.record.width], 1));
</script>

<template>
  <div class="record-chip">
    <ConfirmPopover icon="trash" action="Delete sample" danger @confirm="session.call('removeRecord', { id: record.id })">
      <FrameView :mat="mat" width="100%" />
    </ConfirmPopover>
  </div>
</template>

<style scoped>
.record-chip { inline-size: 8rem; }
.record-chip > :deep(.confirm-area) {
  padding: 0.4em;
  border-radius: 0.4em;
  background: var(--tint-2);
}
.record-chip > :deep(.confirm-area:hover) { background: var(--tint-4); }
.record-chip > :deep(.confirm-area[aria-expanded="true"]) { outline: 2px solid var(--accent-bright); outline-offset: -2px; }
</style>
