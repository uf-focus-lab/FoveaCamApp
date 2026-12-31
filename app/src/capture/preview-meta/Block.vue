<script setup lang="ts">
import { computed } from "vue";
import PreviewMetaItem from "./Item.vue";

const props = defineProps<{
  name: string;
  meta: Record<string, any>;
}>();

const data = computed(() => {
  try {
    return JSON.parse(JSON.stringify(props.meta));
  } catch (e) {
    return null;
  }
});
</script>

<template>
  <div class="meta">
    <div class="header">
      <div class="title">{{ name }}</div>
      <div>
        <slot></slot>
      </div>
    </div>
    <div v-if="data" class="grid">
      <PreviewMetaItem v-for="[k, v] of Object.entries(data)" :key="k" :name="k" :value="v" />
    </div>
    <span v-else class="error" title="Metadata is not serializable">—</span>
  </div>
</template>

<style lang="scss" scoped>
.meta {
  padding: var(--sp-8);
  border-bottom: 1px solid var(--tint-3);
}

.grid {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  column-gap: var(--sp-6);
  font-size: var(--fs-label);
}

.header {
  display: flex;
  justify-content: space-between;
  align-items: center;
}

.title {
  font-weight: var(--fw-strong);
}

.error {
  color: var(--danger-text);
}
</style>
