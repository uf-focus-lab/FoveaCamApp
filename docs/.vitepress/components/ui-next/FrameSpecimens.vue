<script setup lang="ts">
import { withBase } from 'vitepress';
import { variants } from '../demo-variants';
</script>

<template>
  <iframe class="frame-specimens" :src="withBase(variants.original.page + '?window=frames')"
    title="Original FrameView and StreamView examples" loading="lazy" allow="fullscreen" allowfullscreen />
</template>

<style scoped>
.frame-specimens {
  display: block;
  inline-size: 100%;
  block-size: 230px;
  border: 0;
}
</style>
