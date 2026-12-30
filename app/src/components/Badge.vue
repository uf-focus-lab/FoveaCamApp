<script setup lang="ts">
defineProps<{
    color?: string;
    solid?: boolean;
}>();
</script>

<template>
    <div
        class="badge"
        :class="{ solid }"
        :style="{ '--theme': color ?? 'gray' }"
    >
        <slot></slot>
    </div>
</template>

<style scoped lang="scss">
.badge {
    display: inline-block;
    padding: 0 var(--sp-4);
    border-radius: var(--radius);
    font-size: var(--fs-label);
    line-height: var(--h-table-row);
    font-weight: normal;
    white-space: nowrap;
    color: var(--theme);
    border: 1.5px solid var(--theme);
    &.solid {
        background-color: var(--theme);
        color: black;
    }
}
</style>
