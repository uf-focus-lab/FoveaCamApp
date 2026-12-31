<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { useSession } from "@lib/orchestrator/client";
import { ROLE } from "@lib/camera-config";
import StreamView from "@src/components/StreamView.vue";
import UiIcon from "@src/ui/UiIcon.vue";
import { multiFovea } from "./contract";
import { useGalleryView } from "./gallery";
import { useTargetFrames } from "./target-frames";

const { view, select } = useGalleryView();
const enlarged = ref(false);
watch(() => view.value.selected, id => {
  if (id === null) enlarged.value = false;
});
const focus = computed(() => enlarged.value ? view.value.selected : null);
const session = useSession(multiFovea, "multi-fovea");
const frames = useTargetFrames(session, () => focus.value, () => view.value.rows.find(row => row.steering)?.id);
const tiles = computed(() => view.value.rows
  .filter(row => !focus.value || row.id === focus.value)
  .map(row => ({ ...row, sides: row.eyes === "stereo" ? ["L", "R"] as const : [row.eyes] })));
const streams = computed(() => tiles.value.map(row => ({
  ...row,
  views: row.sides.map(eye => ({ eye, tile: row.enabled ? frames.frame(row.id, eye) : null })),
})));

function toggle(id: string) {
  if (focus.value) enlarged.value = false;
  else {
    select(id);
    enlarged.value = true;
  }
}
function onKey(event: KeyboardEvent) {
  if (event.key === "Escape") enlarged.value = false;
}

const panel = ref<HTMLElement>();
const size = ref({ width: 0, height: 0 });
let observer: ResizeObserver;
onMounted(() => {
  observer = new ResizeObserver(([entry]) => { size.value = entry.contentRect; });
  observer.observe(panel.value!);
  window.addEventListener("keydown", onKey);
});
onUnmounted(() => {
  observer.disconnect();
  window.removeEventListener("keydown", onKey);
});

const layout = computed(() => {
  const { width, height } = size.value;
  const gap = 10, header = 28;
  const spans = tiles.value.map(t => t.sides.length);
  const total = spans.reduce<number>((sum, n) => sum + n, 0);
  const stack = spans.length === 1 && spans[0] === 2 && width < 4 / 3 * (height - header);
  let cell = 0;
  // Leave each pair intact when counting wraps. Each eye gets the same image area.
  for (let count = Math.max(...spans); count <= total && count > 0; count++) {
    let rows = 1, used = 0;
    for (const span of spans) {
      if (used + span > count) { rows++; used = 0; }
      used += span;
    }
    const w = (width + gap) / count - gap;
    const h = (height + gap) / rows - gap - header;
    cell = Math.max(cell, Math.min(w, h * 4 / 3));
  }
  if (stack) cell = Math.min(width, (height - header - 2) * 2 / 3);
  return {
    "--eye": Math.floor(cell) + "px", "--gap": gap + "px", "--caption": header + "px",
    "--columns": stack ? 1 : 2,
  };
});
</script>

<template>
  <section ref="panel" class="gallery" :style="layout" aria-label="Target gallery">
    <div v-if="!tiles.length" class="empty">No targets</div>
    <button v-for="row in streams" :key="row.id" type="button" class="group"
      :class="{ selected: row.id === view.selected, highlighted: row.hovered, stereo: row.eyes === 'stereo', enlarged: focus }"
      :style="{ '--color': row.color }" :aria-pressed="row.id === view.selected"
      :aria-label="focus ? 'Show all targets' : 'Enlarge target ' + row.number"
      :title="focus ? 'Show all targets (Esc)' : 'Enlarge target ' + row.number"
      @click="toggle(row.id)">
      <span class="caption">
        <b>#{{ row.number }}</b>
        <UiIcon :name="focus ? 'grid' : 'expand'" />
      </span>
      <span class="pair">
        <span class="eye" v-for="{ eye, tile } in row.views" :key="eye">
          <StreamView v-if="tile" class="sensor" :feed="tile.feed" :stages="tile.stages" :projectable="false" :name="`${ROLE[eye]} · #${row.number}`" :theme="row.color" />
          <span class="empty" v-else>{{ row.steering ? '' : row.pending ? 'Pending' : row.enabled ? '—' : 'Off' }}</span>
          <small>{{ eye }}</small>
        </span>
      </span>
    </button>
  </section>
</template>

<style scoped>
.gallery {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  align-content: center;
  height: 100%;
  box-sizing: border-box;
  padding: var(--gap);
  gap: var(--gap);
  background: var(--bg-app);
}
.group {
  position: relative;
  font: inherit;
  color: var(--text);
  background: color-mix(in srgb, var(--color) 6%, var(--bg-panel-alt));
  border: none;
  border-radius: var(--radius);
  padding: 0;
  cursor: zoom-in;
  overflow: hidden;
}
.group.enlarged { cursor: zoom-out; }
.group::after {
  content: "";
  position: absolute;
  inset: 0;
  border: 1px solid color-mix(in srgb, var(--color) 50%, transparent);
  border-radius: inherit;
  pointer-events: none;
}
.group.selected { background: color-mix(in srgb, var(--color) 19%, var(--bg-app)); }
.group.selected::after { border: 2px solid var(--color); }
.group:hover::after { border-color: var(--color); }
.group.highlighted { outline: 2px solid var(--color); outline-offset: 2px; }
.group.highlighted .caption { background: color-mix(in srgb, var(--color) 24%, transparent); }
.caption {
  contain: inline-size;
  display: flex;
  align-items: center;
  gap: var(--sp-6);
  height: var(--caption);
  padding: 0 var(--sp-8);
  font-size: var(--fs-body);
}
b { color: var(--color); font-variant-numeric: tabular-nums; }
.caption svg { color: var(--text-muted); margin-left: auto; }
.group:hover svg { color: var(--text); }
.pair { display: grid; grid-template-columns: var(--eye); gap: var(--sp-2); background: var(--bg-chrome); }
.stereo .pair { grid-template-columns: repeat(var(--columns), var(--eye)); }
.eye { position: relative; aspect-ratio: 4 / 3; background: var(--bg-canvas); display: grid; place-items: center; }
.sensor { position: absolute; inset: 0; margin: 0 !important; outline: none !important; pointer-events: none; }
.empty { color: var(--text-muted); font-size: var(--fs-body); }
small {
  position: absolute;
  inset: var(--sp-6) auto auto var(--sp-6);
  background: #121214b8;
  color: #e2e3ea;
  padding: 1px var(--sp-4);
  border-radius: var(--radius);
  font: var(--fs-label) var(--font-mono);
}
</style>
