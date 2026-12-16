<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
defineProps<{ mode: string; title?: string }>();
</script>

<template>
  <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor"
    stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <title v-if="title">{{ title }}</title>
    <g v-if="mode === 'L' || mode === 'R' || mode === 'stereo'">
      <circle cx="5.5" cy="10" r="3.7" :opacity="mode === 'R' ? 0.4 : 1" />
      <circle cx="14.5" cy="10" r="3.7" :opacity="mode === 'L' ? 0.4 : 1" />
      <circle v-if="mode !== 'R'" cx="5.5" cy="10" r="1.5" fill="currentColor" stroke="none" />
      <circle v-if="mode !== 'L'" cx="14.5" cy="10" r="1.5" fill="currentColor" stroke="none" />
    </g>
    <g v-else-if="mode === 'mono'">
      <circle cx="10" cy="10" r="5" />
      <circle cx="10" cy="10" r="2" fill="currentColor" stroke="none" />
    </g>
    <g v-else-if="mode === 'off'">
      <circle cx="10" cy="10" r="7" />
      <path d="M5 5l10 10" />
    </g>
    <path v-else-if="mode === 'object'" d="M10 2 17 6v8l-7 4-7-4V6Z M3 6l7 4 7-4M10 10v8" />
    <circle v-else-if="mode === 'ring'" cx="10" cy="10" r="6.8" stroke-width="3.5" stroke-dasharray="1.8 2.47" stroke-linecap="butt" />
    <path v-else-if="mode === 'strip'" d="M2 5h5m4 0h6M2 10h2m4 0h3m4 0h2M2 15h8m4 0h3" stroke-width="2.25" />
    <g v-else-if="mode === 'track'">
      <path d="M7 3H3v4m10-4h4v4M7 17H3v-4m10 4h4v-4" />
      <circle cx="10" cy="10" r="3.25" />
    </g>
    <g v-else-if="mode === 'vergence'">
      <path d="M2 6l4 4-4 4m16-8-4 4 4 4" />
      <circle cx="10" cy="10" r="1.75" />
    </g>
  </svg>
</template>
