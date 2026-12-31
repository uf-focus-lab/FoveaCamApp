<script setup lang="ts">
import { Scale } from "@lib/util/math";
import Vector from "@lib/vector";
import SetPoints from "@src/set-points";
import { titleWhileCut } from "@src/ui/cut-title";
import { computed, watch } from "vue";
const props = defineProps<{
  select?: number | null;
  points: SetPoints;
  unit?: string | Scale | (string | Scale)[];
}>();
const emit = defineEmits<{
  (e: "update:select", v: number | null): void;
  (e: "update:hover", v: number | null): void;
}>();
const error = computed(() =>
  props.points.output instanceof Error ? props.points.output : null,
);
watch(
  () => props.points.output,
  (o) => {
    const { select } = props;
    if (select != null && Array.isArray(o) && select in o) return;
    emit("update:select", null);
  },
);
function getUnit(i: number) {
  const { unit } = props;
  if (Array.isArray(unit)) return unit[i];
  return unit;
}
</script>

<template>
  <div
    class="point-list"
    v-if="Array.isArray(points.output) && points.output.length > 0"
  >
    <button
      v-for="(p, i) in points"
      type="button"
      class="point-entry"
      :class="{ selected: i === select }"
      :aria-pressed="i === select"
      :key="i"
      @click="emit('update:select', select !== i ? i : null)"
      @mouseenter="emit('update:hover', i)"
      @mouseleave="emit('update:hover', null)"
    >
      <pre class="sequence">{{ (i + 1).toString().padStart(2, "0") }}</pre>
      <pre class="coordinates" @pointerenter="titleWhileCut">{{
        p.map((v, j) => Scale.pm(v, 2, getUnit(j)).replace(/ +/g, "")).join(", ")
      }}</pre>
    </button>
  </div>
  <div v-else-if="error" class="none">
    <strong>{{ error.name }}</strong>
    <span>{{ error.message }}</span>
  </div>
  <div v-else class="none">No set points</div>
</template>

<style scoped lang="scss">
.none {
  display: grid;
  place-content: center;
  flex: auto;
  color: var(--text-muted);
  font-size: var(--fs-label);
  text-align: center;
  user-select: none;
  strong { color: var(--danger-text); }
  span { color: var(--warn); }
}
// Never higher than what stands beside it.
.point-list {
  flex: 1 1 0;
  min-block-size: 0;
  overflow: hidden auto;
  font-size: var(--fs-label);
}
.point-entry {
  inline-size: 100%;
  block-size: var(--h-row);
  padding: 0;
  border: none;
  background: none;
  color: inherit;
  font: inherit;
  text-align: inherit;
  display: flex;
  align-items: center;
  gap: var(--sp-4);
  &:hover { background-color: var(--tint-1); }
  &.selected { color: var(--text); background-color: var(--accent); }
}
pre { margin: 0; font-family: inherit; }
.sequence {
  user-select: none;
  color: var(--text-muted);
  min-inline-size: 3ch;
  text-align: right;
  .selected & { color: inherit; }
}
.coordinates { min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; }
</style>
