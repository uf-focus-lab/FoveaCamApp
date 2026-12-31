<script setup lang="ts">
import SetPoints from "@src/set-points";
import UiTextArea from "@src/ui/UiTextArea.vue";
import { computed } from "vue";
const props = defineProps<{
  points: SetPoints;
}>();
const error = computed(() =>
  props.points.output instanceof Error ? props.points.output : null,
);
</script>

<template>
  <UiTextArea v-model="points.raw" :invalid="!!error" label="Set points, one a line" placeholder="0.0, 0.0" />
</template>
