<!-- -------------------------------------------------
Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
This source code is licensed under the MIT license.
You may find the full license in project root directory.
--------------------------------------------------- -->
<!-- The handle on top of a drawer: a small tab while it is closed, a bar to drag while it is open. -->
<script setup lang="ts">
import { FontAwesomeIcon as Icon } from "@fortawesome/vue-fontawesome";
import { faGripLines, faChevronUp } from "@fortawesome/free-solid-svg-icons";

defineProps<{ open: boolean }>();
</script>

<template>
  <button type="button" class="handle" :class="open ? 'grab-area' : 'edge-button'" :aria-expanded="open">
    <Icon :icon="open ? faGripLines : faChevronUp" />
  </button>
</template>

<style scoped lang="scss">
.handle {
  position: absolute;
  bottom: 100%;
  left: 50%;
  transform: translateX(-50%);
  display: grid;
  place-items: center;
  padding: 0;
  border: 0;
  color: var(--text);
  font: inherit;
  font-size: var(--fs-label);

  &:focus-visible {
    z-index: 1;
    outline: 2px solid var(--accent-bright);
    outline-offset: -2px;
  }
}

.edge-button {
  cursor: pointer;
  inline-size: var(--w-short);
  block-size: var(--h-caption);
  border-radius: var(--radius) var(--radius) 0 0;
  background: color-mix(in srgb, var(--bg-chrome) 40%, transparent);

  &:hover,
  &:focus-visible {
    background: var(--bg-chrome);
  }
}

.grab-area {
  cursor: ns-resize;
  width: 100%;
  block-size: var(--sp-12);
  background: var(--bg-app);
  border-block: 0.5px solid var(--tint-8);
  user-select: none;

  &:hover,
  &:focus-visible {
    background: var(--bg-chrome);
  }
}
</style>
