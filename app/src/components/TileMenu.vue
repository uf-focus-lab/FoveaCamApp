<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
  The menu of a tile: what its picture is, the controls of its camera, and what can be done with it.
  It stands outside the tile, over which steering stops, and a press outside closes it and does no more.
  spec: docs/spec/application/camera-controls.md#tile-menu -->
<script setup lang="ts">
import { inject, onBeforeUnmount, ref, useTemplateRef, watch } from "vue";
import "@src/ui/controls.css";
import "@src/ui/native-controls.css";
import UiButton from "@src/ui/UiButton.vue";
import UiPopover from "@src/ui/UiPopover.vue";
import UiRow from "@src/ui/UiRow.vue";
import { CAMERA_ROWS, nextStop } from "./tile-menu";

const props = defineProps<{
  at: { x: number; y: number };
  title?: string | null;
  info: Record<string, string>;
  hints?: Record<string, string>;
  serial: string | null;
  actions: { icon: string; label: string; run(): void }[];
}>();
const emit = defineEmits<{ close: [] }>();

const cameraRows = inject(CAMERA_ROWS, null);
const body = useTemplateRef<HTMLElement>("body");
const open = ref(false);
watch(open, (now) => { if (!now) emit("close"); });
/** Opens once its height is known, or without the rows of a camera that does not answer. */
const show = () => { open.value = true; };
const ANSWER_MS = 200;
const late = setTimeout(show, props.serial && cameraRows ? ANSWER_MS : 0);

function step(event: KeyboardEvent) {
  if (event.target instanceof HTMLInputElement) return; // a value being typed
  const stops = Array.from(body.value!.querySelectorAll<HTMLElement>("[role='slider'][tabindex='0'], button:not(:disabled)"));
  const next = nextStop(stops.length, stops.indexOf(document.activeElement as HTMLElement), event.key);
  if (next === null) return;
  event.preventDefault();
  event.stopPropagation(); // an arrow on a slider would move its value
  stops[next]!.focus();
}

const outside = (event: Event) => !body.value?.contains(event.target as Node) && !(event.target as Element).matches?.(".ui-popover");
const stop = (event: Event) => {
  event.preventDefault();
  event.stopImmediatePropagation();
};
/** The press that closes the menu steers no mirror and presses no button. */
function press(event: MouseEvent) {
  if (!outside(event)) return;
  event.stopImmediatePropagation();
  if (event.type !== "pointerdown" || event.button !== 0) return;
  addEventListener("click", stop, { capture: true, once: true });
  addEventListener("pointerup", () => setTimeout(() => removeEventListener("click", stop, true)), { capture: true, once: true });
}
addEventListener("pointerdown", press, true);
addEventListener("mousedown", press, true);
onBeforeUnmount(() => {
  clearTimeout(late);
  removeEventListener("pointerdown", press, true);
  removeEventListener("mousedown", press, true);
});

function run(action: { run(): void }) {
  open.value = false;
  action.run();
}
</script>

<template>
  <UiPopover v-model:open="open" :anchor="null" :at="at" label="Tile">
    <div ref="body" class="tile-menu ui-controls native-controls" tabindex="-1" autofocus @keydown.capture="step">
      <section class="info">
        <strong v-if="title">{{ title }}</strong>
        <UiRow v-if="serial" label="Serial"><template #value>{{ serial }}</template></UiRow>
        <UiRow v-for="(value, name) in info" :key="name" :label="name" :title="hints?.[name]"><template #value>{{ value }}</template></UiRow>
      </section>
      <section>
        <component :is="cameraRows" v-if="serial && cameraRows" :serial="serial" @ready="show" />
        <slot />
      </section>
      <section v-if="actions.length">
        <UiButton v-for="action in actions" :key="action.label" class="action" variant="quiet" :icon="action.icon"
          @click="run(action)">{{ action.label }}</UiButton>
      </section>
    </div>
  </UiPopover>
</template>

<style scoped>
.tile-menu { --w-slider: 100%; inline-size: calc(var(--w-side) - 2 * var(--sp-8)); font-size: var(--fs-body); }
.tile-menu:focus { outline: none; }
section { display: grid; gap: var(--sp-2); }
section:empty { display: none; }
section + section { margin-block-start: var(--sp-6); padding-block-start: var(--sp-6); border-block-start: 1px solid var(--border-strong); }
.info { gap: 0; }
strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--fs-title); }
.tile-menu .action { justify-content: flex-start; }
</style>
