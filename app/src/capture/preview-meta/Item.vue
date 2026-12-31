<script setup lang="ts">
import { computed, ref } from "vue";

const props = withDefaults(defineProps<{ name: string; value: unknown; expand?: boolean }>(), { expand: true });

const open = ref(props.expand);
const entries = computed(() =>
  typeof props.value === "object" && props.value !== null ? Object.entries(props.value) : null);
const preview = computed(() => JSON.stringify(props.value));
</script>

<template>
  <div class="name" :class="{ toggle: entries }" @click="open = !open">{{ name }}</div>
  <code v-if="!entries" class="value">{{ value }}</code>
  <code v-else-if="!open" class="value preview" @click="open = true">{{ preview }}</code>
  <div v-else class="nested">
    <Item v-for="[k, v] in entries" :key="k" :name="k" :value="v" :expand="false" />
  </div>
</template>

<style lang="scss" scoped>
.name {
  font-weight: var(--fw-strong);
  white-space: nowrap;
  &.toggle {
    cursor: pointer;
  }
}
.value {
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  &.preview {
    color: var(--text-faint);
    cursor: pointer;
  }
}
.nested {
  display: grid;
  grid-template-columns: subgrid;
  grid-column: 1 / -1;
  padding-left: var(--sp-12);
}
</style>
