<!-- A list of 22 px rows, 2 px apart, that always shows whole rows; chevrons appear where there are more. -->
<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, useTemplateRef } from "vue";
import UiIcon from "@src/ui/UiIcon.vue";

defineProps<{ label: string }>();
const scroller = useTemplateRef<HTMLElement>("scroller");
const content = useTemplateRef<HTMLElement>("content");
const above = ref(false), below = ref(false);

function measure() {
  const { scrollTop, scrollHeight, clientHeight } = scroller.value!;
  above.value = scrollTop > 1;
  below.value = scrollHeight - clientHeight - scrollTop > 1;
}
const page = (direction: 1 | -1) => scroller.value!.scrollBy({ top: direction * scroller.value!.clientHeight });

const sizes = new ResizeObserver(measure);
onMounted(() => { sizes.observe(scroller.value!); sizes.observe(content.value!); });
onBeforeUnmount(() => sizes.disconnect());
</script>

<template>
  <section class="row-scroller" :aria-label="label">
    <div ref="scroller" class="scroller" @scroll.passive="measure"><div ref="content"><slot /></div></div>
    <div class="more">
      <button type="button" :class="{ shown: above }" title="More above" aria-label="More above" tabindex="-1" @click="page(-1)"><UiIcon name="chevron-up" :size="12" /></button>
      <button type="button" :class="{ shown: below }" title="More below" aria-label="More below" tabindex="-1" @click="page(1)"><UiIcon name="chevron-down" :size="12" /></button>
    </div>
  </section>
</template>

<style scoped>
.row-scroller {
  --row: calc(var(--h-control) + var(--sp-2));
  flex: none; display: grid; grid-template-columns: minmax(0, 1fr) 18px; box-sizing: content-box; padding: var(--sp-4) 0 var(--sp-4) var(--sp-4);
  min-block-size: calc(var(--least-rows, 1) * var(--row) - 2px); max-block-size: calc(var(--most-rows) * var(--row) - 2px);
  border-block-end: 1px solid var(--ui-divider);
}
.scroller { min-block-size: 0; max-block-size: inherit; overflow-y: auto; scroll-snap-type: y mandatory; }
.more { display: flex; flex-direction: column; justify-content: space-between; }
.more button {
  display: grid; place-items: center; inline-size: 18px; block-size: 18px; padding: 0; border: 0; border-radius: var(--radius);
  background: none; color: var(--ui-accent); cursor: pointer; visibility: hidden;
}
.more button.shown { visibility: visible; }
.more button:hover { background: var(--ui-hover); }
</style>
