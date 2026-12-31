<script setup lang="ts">
import { codiconPaths } from './codicon-paths';

withDefaults(defineProps<{
  name: string;
  size?: number;
}>(), { size: 14 });

const outlinePaths: Readonly<Record<string, string | undefined>> = {
  'pattern-ellipse': 'M17 10a7 4.5 0 1 1-14 0 7 4.5 0 1 1 14 0Z',
  'pattern-triangle': 'M10 4.5 17 15H3Z',
  'pattern-saw': 'M3 14 10 6v8l7-8',
  'copy': 'M7.5 7h9v10h-9ZM4 13V3h9',
  'update': 'M10 3v9.5M6 9l4 4 4-4M4 16.5h12',
  'two-peaks': 'M2.500 15.500 6.500 5l3.500 8 3.500-8 4 10.500',
  'trash': 'M3.500 5.500h13M8 5.500v-2h4v2M5 5.500l.8 11.500h8.4l.8-11.500M8.300 8.500v5.500M11.700 8.500v5.500',
  'eye': 'M1.500 10S4.500 4.500 10 4.500 18.500 10 18.500 10 15.500 15.500 10 15.500 1.500 10 1.500 10ZM10 7.500a2.500 2.500 0 1 0 0 5 2.500 2.500 0 0 0 0-5Z',
  'hourglass': 'M5 3h10M5 17h10M6 3c0 4.500 8 9.500 8 14M14 3c0 4.500-8 9.500-8 14',
  'history': 'M10 3a7 7 0 1 1-6.500 4.400M3 3.500l.5 4 4-.5M10 6v4.200l2.800 1.800',
  'search': 'M8.500 3a5.500 5.500 0 1 0 0 11 5.500 5.500 0 0 0 0-11ZM12.500 12.500 17 17',
  'layers': 'M10 3 17.500 7 10 11 2.500 7ZM3 11.500l7 4 7-4',
  'file-import': 'M12 3H5v14h10V6ZM10 14V8M7.500 11.500 10 14l2.500-2.500',
  'save': 'M3.500 3.500H14L16.500 6v10.500h-13ZM6.500 3.500v4h6v-4M6.500 16.500v-5h7v5',
  'fit': 'M10 2.500v5M8 5.500l2 2 2-2M10 17.500v-5M8 14.500l2-2 2 2M2.500 10h5M5.500 8l2 2-2 2M17.500 10h-5M14.500 8l-2 2 2 2',
  'shrink': 'M7.500 3v4.500H3M12.500 3v4.500H17M7.500 17v-4.500H3M12.500 17v-4.500H17',
  'graph': 'M3 4h5v4H3ZM12 4h5v4h-5ZM7.500 12.500h5v4h-5ZM5.500 8 9 12.500M14.500 8 11 12.500',
  'code': 'M7 5.5 2.500 10 7 14.500M13 5.500 17.500 10 13 14.500',
  'clear-list': 'M3 5h14M3 10h6M3 15h5M12 10.5l5 5M17 10.5l-5 5',
};
const lucideNames = new Set(['sun', 'moon', 'unlink', 'monitor', 'sliders']);
// Lucide outlines normalized to the optical stroke of the Codicon family.
// Source and license: https://github.com/lucide-icons/lucide/blob/main/LICENSE
const outlineStyle = {
  fill: 'none',
  stroke: 'currentColor',
  'stroke-width': 1.65,
  'stroke-linecap': 'round',
  'stroke-linejoin': 'round',
} as const;
</script>

<template>
  <svg :width="size" :height="size"
    :viewBox="codiconPaths[name] ? '0 0 300 300' : lucideNames.has(name) ? '0 0 24 24' : '0 0 20 20'"
    fill="currentColor" aria-hidden="true" focusable="false">
    <path v-if="codiconPaths[name]" :d="codiconPaths[name]" transform="translate(0 300) scale(1 -1)" />
    <path v-else-if="name === 'play-armed'" d="M5.5 3.5v13L16.5 10Z" />
    <path v-else-if="outlinePaths[name]" :d="outlinePaths[name]" v-bind="outlineStyle" />
    <g v-else-if="name === 'gallery'" v-bind="outlineStyle">
      <rect x="5" y="2.5" width="13" height="12" rx="1.5" />
      <path d="M2 6v10a1.5 1.5 0 0 0 1.5 1.5H15M5 12l4-4 3 3 2-2 4 4" />
      <circle cx="14" cy="6" r="1.1" fill="currentColor" stroke="none" />
    </g>
    <g v-else-if="name === 'sun'" v-bind="outlineStyle">
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2" />
      <path d="M12 20v2" />
      <path d="m4.93 4.93 1.41 1.41" />
      <path d="m17.66 17.66 1.41 1.41" />
      <path d="M2 12h2" />
      <path d="M20 12h2" />
      <path d="m6.34 17.66-1.41 1.41" />
      <path d="m19.07 4.93-1.41 1.41" />
    </g>
    <g v-else-if="name === 'moon'" v-bind="outlineStyle">
      <path d="M20.985 12.486a9 9 0 1 1-9.473-9.472c.405-.022.617.46.402.803a6 6 0 0 0 8.268 8.268c.344-.215.825-.004.803.401" />
    </g>
    <g v-else-if="name === 'unlink'" v-bind="outlineStyle">
      <path d="m18.84 12.25 1.72-1.71h-.02a5.004 5.004 0 0 0-.12-7.07 5.006 5.006 0 0 0-6.95 0l-1.72 1.71" />
      <path d="m5.17 11.75-1.71 1.71a5.004 5.004 0 0 0 .12 7.07 5.006 5.006 0 0 0 6.95 0l1.71-1.71" />
      <line x1="8" x2="8" y1="2" y2="5" />
      <line x1="2" x2="5" y1="8" y2="8" />
      <line x1="16" x2="16" y1="19" y2="22" />
      <line x1="19" x2="22" y1="16" y2="16" />
    </g>
    <g v-else-if="name === 'monitor'" v-bind="outlineStyle">
      <rect width="20" height="14" x="2" y="3" rx="2" />
      <line x1="8" x2="16" y1="21" y2="21" />
      <line x1="12" x2="12" y1="17" y2="21" />
    </g>
    <g v-else-if="name === 'sliders'" v-bind="outlineStyle">
      <path d="M10 5H3" />
      <path d="M12 19H3" />
      <path d="M14 3v4" />
      <path d="M16 17v4" />
      <path d="M21 12h-9" />
      <path d="M21 19h-5" />
      <path d="M21 5h-7" />
      <path d="M8 10v4" />
      <path d="M8 12H3" />
    </g>
  </svg>
</template>
