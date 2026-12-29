<script setup lang="ts">
import ElementSize from "@lib/element-size";
import { useTemplateRef } from "vue";
import UiButton from "@src/ui/UiButton.vue";
import "@src/ui/native-controls.css";

withDefaults(defineProps<{ title?: string }>(), { title: "Back" });
const emit = defineEmits<{
    (e: "back"): void;
}>();
const bar = useTemplateRef<HTMLElement>("nav-back");
const size = new ElementSize(bar);
</script>

<template>
    <div class="nav-back ui-controls native-controls" ref="nav-back">
        <UiButton class="nav-back-button" icon="chevron-left" variant="quiet" :title="title" :aria-label="title" @click="emit('back')" />
        <slot></slot>
    </div>
</template>

<style scoped>
.nav-back {
    display: flex;
    flex-direction: row;
    width: 100%;
    position: absolute;
    top: 0;
    left: 0;
    right: 0;
    height: 3em;
    background-color: var(--bg-app);
    justify-content: flex-start;
    align-items: center;
    border-bottom: 1px solid var(--border-muted);
    & > :deep(*) {
        margin: 0.5em 1em;
    }
    & > .nav-back-button {
        height: 100%;
        inline-size: 3em;
        margin: 0;
    }
}
</style>
