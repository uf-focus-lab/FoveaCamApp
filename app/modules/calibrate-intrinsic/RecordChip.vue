<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<!-- A captured sample: a double click enlarges it, and the cross in its corner deletes it at the second press. -->
<script setup lang="ts">
import { computed, ref } from "vue";
import { makeMat } from "@lib/mat";
import type { Session } from "@lib/orchestrator/client";
import FrameView from "@src/components/FrameView.vue";
import { useArmed } from "@src/connector/arm";
import UiIcon from "@src/ui/UiIcon.vue";
import type { CalibrateIntrinsicContract, RecordThumb } from "./contract";

const props = defineProps<{ record: RecordThumb; session: Pick<Session<CalibrateIntrinsicContract>, "call"> }>();
/** The downscaled Mono8 preview. */
const mat = computed(() => makeMat(props.record.data, [props.record.height, props.record.width], 1));

const chip = ref<HTMLElement | null>(null);
const enlarge = () => document.fullscreenElement ? document.exitFullscreen() : chip.value?.requestFullscreen();
const { armed, press } = useArmed();
function remove(event: MouseEvent) {
  // The second click of a double click does not answer.
  if (event.detail <= 1 && press("delete", true)) void props.session.call("removeRecord", { id: props.record.id });
}
</script>

<template>
  <div ref="chip" class="record-chip" title="Double-click to enlarge" @dblclick="enlarge">
    <FrameView flush :info="false" :fullscreen="false" :title="(null as any)" :mat="mat" width="100%" />
    <button type="button" class="delete" :class="{ armed }" :title="armed ? 'Press again to delete the sample' : 'Delete sample'" :aria-label="armed ? 'Press again to delete the sample' : 'Delete sample'"
      @dblclick.stop @keydown.enter.space="$event.repeat && $event.preventDefault()" @click.stop="remove"><template v-if="armed">Delete?</template><UiIcon v-else name="close" :size="10" /></button>
  </div>
</template>

<style scoped>
.record-chip { position: relative; }
.record-chip:fullscreen { display: grid; align-content: center; background: var(--bg-canvas); }
.delete { position: absolute; inset: var(--sp-2) var(--sp-2) auto auto; display: grid; place-items: center; min-inline-size: var(--h-table-row); block-size: var(--h-table-row); padding: 0 var(--sp-2);
  border: 0; border-radius: var(--radius); background: var(--bg-app); color: var(--text); font: var(--fs-label) var(--font-mono); cursor: pointer; opacity: 0; }
.record-chip:hover > .delete, .delete:focus-visible, .delete.armed { opacity: 1; }
.delete.armed { background: var(--warn); color: var(--bg-app); font-weight: 600; }
</style>
