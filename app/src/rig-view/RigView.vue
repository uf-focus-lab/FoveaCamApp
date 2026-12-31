<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<!--
  The rig as it stands: its model, lit where the probe found a part, and a card for each part in a
  corner of its own, tied to the part by a line. Without the model or WebGL: the `fallback` picture in
  its place.
  spec: docs/spec/application/windows.md#welcome
-->
<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, useTemplateRef, watch } from "vue";
import { THEME } from "@lib/camera-config";
import type { Card, Found, PartId } from "@lib/rig-cards";
import Badge from "../components/Badge.vue";
import StateGlyph from "../components/StateGlyph.vue";
import UiIcon from "../ui/UiIcon.vue";
import UiPanel from "../ui/UiPanel.vue";
import UiRow from "../ui/UiRow.vue";
import { leaderStart, type Point, type Rect } from "./leader";
import { rigModel } from "./model";
import type { RigScene } from "./scene";

const props = defineProps<{ cards: Card[] }>();

const view = useTemplateRef<HTMLElement>("view");
const canvas = useTemplateRef<HTMLCanvasElement>("canvas");
const cardElements = useTemplateRef<HTMLElement[]>("cardElements");
const model = rigModel();
const flat = ref(!model);
const hovered = ref<PartId | null>(null), focused = ref<PartId | null>(null);
const hot = computed(() => hovered.value ?? focused.value);
const anchors = shallowRef<Record<PartId, Point> | null>(null);
const scene = shallowRef<RigScene | null>(null);

const found = computed(() => Object.fromEntries(props.cards.map((card) => [card.part, card.found])) as Record<PartId, Found>);
const tone = (part: PartId) => (part === "controller" ? "var(--accent-bright)" : THEME[part]);

const leaders = computed(() => {
  const at = anchors.value;
  if (!at || flat.value) return [];
  return props.cards.flatMap(({ part }) => {
    const card = cardElements.value?.find((element) => element.dataset.part === part);
    const to = at[part];
    const from = card && leaderStart({ x: card.offsetLeft, y: card.offsetTop, width: card.offsetWidth, height: card.offsetHeight }, to);
    return from ? [{ part, from, to }] : [];
  });
});

function dropScene(): void {
  scene.value?.dispose();
  scene.value = null;
  flat.value = true;
}

let gone = false;
const size = shallowRef<{ width: number; height: number; free: Rect } | null>(null);
/** The rig, or its picture, goes between the upper and the lower cards. */
const resize = new ResizeObserver(([entry]) => {
  const { width, height } = entry!.contentRect, card = (part: PartId) => cardElements.value!.find((element) => element.dataset.part === part)!;
  const top = card("R").offsetTop + card("R").offsetHeight;
  size.value = { width, height, free: { x: 0, y: top, width, height: card("C").offsetTop - top } };
});
onMounted(async () => {
  resize.observe(view.value!);
  if (!model) return;
  try {
    const [{ createRigScene }, file] = await Promise.all([import("./scene"), model()]);
    const made = await createRigScene(canvas.value!, file, { drawn: (next) => { anchors.value = next; }, lost: dropScene });
    if (gone) return made.dispose();
    scene.value = made;
    made.setFound(found.value);
  } catch (error) {
    console.warn("[welcome] no 3D view:", error);
    flat.value = true;
  }
});
onBeforeUnmount(() => {
  gone = true;
  resize.disconnect();
  scene.value?.dispose();
});
watch([scene, size], ([made, next]) => { if (next) made?.resize(next.width, next.height, next.free); });
watch(found, (next) => scene.value?.setFound(next));
watch(hot, (next) => scene.value?.setHot(next));

function hover(event: PointerEvent): void {
  if (!event.buttons) hovered.value = scene.value?.pick({ x: event.offsetX, y: event.offsetY }) ?? null;
}
/** The keyboard lights a part as the pointer does; a click does not keep it lit. */
function focus(part: PartId, event: FocusEvent): void {
  if ((event.target as HTMLElement).matches(":focus-visible")) focused.value = part;
}
</script>

<template>
  <div ref="view" class="rig-view" :class="{ flat }">
    <canvas v-show="!flat" ref="canvas" aria-hidden="true" @pointermove="hover" @pointerleave="hovered = null" @dblclick="scene?.reset()"></canvas>
    <div v-if="flat && size" class="picture" :style="{ top: `${size.free.y}px`, height: `${size.free.height}px` }"><slot name="fallback" /></div>
    <svg class="leaders" aria-hidden="true">
      <g v-for="{ part, from, to } in leaders" :key="part" :class="{ hot: part === hot, missing: found[part] === false }" :style="{ color: tone(part) }">
        <line :x1="from.x" :y1="from.y" :x2="to.x" :y2="to.y" />
        <circle v-if="part === 'controller'" :cx="to.x" :cy="to.y" r="3" :class="{ hollow: !found[part] }" />
      </g>
    </svg>
    <template v-for="{ part, to } in leaders" :key="part">
      <Badge v-if="part !== 'controller'" class="tag" aria-hidden="true" :solid="!!found[part]" :color="tone(part)" :style="{ left: `${to.x}px`, top: `${to.y}px` }">{{ part }}</Badge>
    </template>
    <article v-for="card in cards" :key="card.part" ref="cardElements" :data-part="card.part" class="card"
      :class="[card.part, { hot: card.part === hot, found: card.found, missing: card.found === false }]" :style="{ '--tone': tone(card.part) }"
      tabindex="0" role="group" :aria-label="`${card.name}: ${card.title}`"
      @pointerenter="hovered = card.part" @pointerleave="hovered = null" @focus="focus(card.part, $event)" @blur="focused = null">
      <UiPanel :title="card.name">
        <template #head>
          <Badge v-if="card.part !== 'controller'" :color="tone(card.part)">{{ card.part }}</Badge>
          <StateGlyph class="state" :title="card.title" :icon="card.found === false ? 'unlink' : undefined"
            :state="card.found === null ? 'idle' : card.found ? 'ok' : 'warning'" />
        </template>
        <UiRow v-for="row in card.rows" :key="row.label" :label="row.label" :title="row.title">
          <template #value>
            <span class="value">{{ row.value }}<StateGlyph v-if="row.state" :state="row.state" :size="12" />
              <span v-if="row.seen" class="seen" role="img" :aria-label="row.title"><UiIcon name="history" :size="12" /></span></span>
          </template>
        </UiRow>
      </UiPanel>
    </article>
  </div>
</template>

<style scoped>
.rig-view { position: relative; flex: 1; min-block-size: 0; overflow: hidden; }
canvas { position: absolute; inset: 0; inline-size: 100%; block-size: 100%; cursor: grab; }
canvas:active { cursor: grabbing; }
.tag { position: absolute; translate: -50% -50%; pointer-events: none; }
.tag:not(.solid) { background: var(--bg-app); }
.leaders { position: absolute; inset: 0; inline-size: 100%; block-size: 100%; pointer-events: none; }
.leaders line { stroke: currentColor; stroke-width: 1; opacity: 0.6; }
.leaders circle { fill: currentColor; stroke: currentColor; }
.leaders circle.hollow { fill: var(--bg-app); }
.leaders .missing line { opacity: 0.4; stroke-dasharray: 3 3; }
.leaders .hot line { stroke-width: 2; opacity: 1; }
/* Four corners: no two cards meet and none leaves the view, whichever way the rig is turned. */
.card {
  position: absolute;
  inline-size: 36%;
  max-inline-size: 28ch;
  border: 1px solid var(--border);
  background: var(--bg-panel-alt);
}
.card.R { left: var(--sp-8); top: var(--sp-8); }
.card.controller { right: var(--sp-8); top: var(--sp-8); }
.card.C { left: var(--sp-8); bottom: var(--sp-8); }
.card.L { right: var(--sp-8); bottom: var(--sp-8); }
.card.hot { border-color: var(--tone); }
.card:focus-visible { outline: 2px solid var(--accent-bright); }
.card.missing { color: var(--text-faint); }
/* The picture has no parts to light: a found card has its colour instead. */
.picture { position: absolute; inset-inline: 0; box-sizing: border-box; padding: var(--sp-8); }
.picture :slotted(img) { display: block; inline-size: 100%; block-size: 100%; object-fit: contain; }
.flat .card { border-inline-start-width: 2px; }
.flat .card.found { border-inline-start-color: var(--tone); }
.state { margin-inline-start: auto; }
.value { display: flex; align-items: center; gap: var(--sp-4); }
.seen { display: inline-grid; color: var(--text-faint); }
</style>
