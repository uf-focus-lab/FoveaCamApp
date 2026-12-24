<script setup lang="ts">
import type { PlugGlyph } from "./model";

withDefaults(defineProps<{ plug: PlugGlyph["plug"]; size?: number }>(), { size: 16 });
</script>

<template>
  <svg :width="size" :height="size" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6"
    stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">
    <path d="M7 2.5V6M13 2.5V6M10 14.5v3" />
    <path d="M4.5 6.5h11V9a5.5 5.5 0 0 1-11 0Z" :fill="plug === 'solid' ? 'currentColor' : 'none'" />
  </svg>
</template>
