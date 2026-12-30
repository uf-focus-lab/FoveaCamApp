<script setup lang="ts">
// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Around an eye's volts pad: why it is off, whether its last target was refused, else how far short of it the eye stops.
import { computed } from "vue";
import { shortText, type MirrorRefusal, type Short } from "@lib/mirror-refusal";
import { refusalTitle } from "./controller-status";
import StateGlyph from "./StateGlyph.vue";

const props = defineProps<{ refused?: MirrorRefusal | null; short: Short | null; /** Why the pad is off. */ waiting?: string }>();
const short = computed(() => (props.refused ? undefined : shortText(props.short)));
const title = computed(() => props.waiting ?? refusalTitle(props.refused ?? null)
  ?? (short.value && `Target beyond the mirror range · ${short.value} short`));
</script>

<template>
  <div class="pad-frame" :class="{ 'ui-refused': refused }" :title="title" :aria-invalid="refused ? true : undefined">
    <slot />
    <span v-if="short" class="short" role="img" :aria-label="title"><StateGlyph state="warning" :size="12" /><span class="word">short</span>{{ short }}</span>
  </div>
</template>

<style scoped>
.pad-frame { position: relative; inline-size: 100%; container: mirror-pad / inline-size; }
/* An eye that stops short stands at an edge, so the middle is free of its head and readouts. */
.short {
  position: absolute; inset: 0; margin: auto; inline-size: fit-content; block-size: fit-content;
  display: flex; align-items: center; gap: var(--sp-4); padding: var(--sp-2) var(--sp-4); border-radius: var(--radius);
  color: var(--warn); background: color-mix(in srgb, black 75%, transparent);
  font: var(--fs-label) var(--font-mono); font-variant-numeric: tabular-nums; pointer-events: none;
}
@container mirror-pad (max-width: 200px) {
  .short { padding: 0; }
  .word { display: none; }
}
</style>
