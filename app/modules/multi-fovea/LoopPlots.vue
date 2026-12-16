<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed } from "vue";
import type { Point2d } from "core/Geometry";
import UiPosView from "@src/ui/UiPosView.vue";
import type { MirrorLoop } from "./contract";
import { eyeTrace, voltageLimit } from "./loop-view";
import { mirrors } from "./mirror-paths";
import type { TargetBadge } from "./rolling-view";

const props = defineProps<{ loop: MirrorLoop | null; focus?: TargetBadge; time: boolean; prediction?: boolean }>();
const limit = computed(() => props.loop ? voltageLimit(props.loop) : 1);
const plots = computed(() => mirrors.map(({ eye, color, label }) => ({
  eye, color, label, trace: props.loop && eyeTrace(props.loop, eye, props.focus?.id ?? null),
})));
const axes = [{ key: "x", color: "#68b8f7" }, { key: "y", color: "#efb763" }] as const;
const xy = (points: Point2d[]) => points.map(p => p.x + "," + p.y).join(" ");
const x = (t: number) => 38 + 332 * t / (props.loop?.periodUs ?? 1);
const y = (v: number) => 62 - 44 * v / limit.value;
function voltage(samples: ReturnType<typeof eyeTrace>["samples"], axis: "x" | "y") {
  return samples.map(p => x(p.t).toFixed(2) + "," + y(p[axis]).toFixed(2)).join(" ");
}
</script>

<template>
  <div class="plots" :class="{ time, blank: !loop }">
    <div v-for="{ eye, color, label, trace } in plots" :key="eye" class="plot" :data-eye="eye">
      <template v-if="!time">
        <b :style="{ color }">{{ eye }}</b>
        <UiPosView :pos="trace?.cursor ?? { x: 0, y: 0 }" :lim="limit" :label="label" :color="color" :interactive="false">
          <template v-if="trace">
            <polyline class="path" :points="xy(trace.samples)" :stroke="color" />
            <polyline v-if="prediction && loop?.predictedXY" :points="xy(loop.predictedXY.map(p => p[eye]))"
              stroke="currentColor" stroke-dasharray="3 4" />
            <g v-for="w in trace.windows" :key="w.startUs" class="exposure" :color="focus?.color">
              <polyline :points="xy(w.points)" stroke="currentColor" />
              <circle v-if="!w.continuation" :cx="w.points[0].x" :cy="w.points[0].y" :r="limit * .043" fill="currentColor" />
            </g>
          </template>
        </UiPosView>
      </template>
      <svg v-else viewBox="0 0 384 128" role="img" :aria-label="label + ' over time'">
        <text x="5" y="12" class="eye" :fill="color">{{ eye }}</text>
        <text x="30" y="12" text-anchor="end">V</text>
        <g v-for="({ key, color: ink }, i) in axes" :key="key" :transform="'translate(' + (40 + 35 * i) + ' 8)'">
          <path d="M0 0h12" :stroke="ink" stroke-width="2" />
          <text x="16" y="4">{{ key.toUpperCase() }}</text>
        </g>
        <rect x="38" y="18" width="332" height="88" rx="2" fill="var(--bg-canvas)" />
        <g v-for="i in 5" :key="i">
          <path :d="'M38 ' + (18 + (i-1)*22) + 'h332'" :stroke="i === 3 ? '#ffffff42' : '#ffffff1a'" />
          <path :d="'M' + (38 + (i-1)*83) + ' 18v91'" stroke="#ffffff1a" />
          <text v-if="loop" x="32" :y="22 + (i-1)*22" text-anchor="end">{{ (3-i) * limit / 2 }}</text>
          <text v-if="loop" :x="38 + (i-1)*83" y="121" :text-anchor="i === 5 ? 'end' : 'middle'">{{ +(loop.periodUs * (i-1) / 4000).toFixed(1) }}</text>
        </g>
        <text x="8" y="121">ms</text>
        <g v-if="trace">
          <rect v-for="w in trace.windows" :key="w.startUs" class="exposure" :fill="focus?.color" fill-opacity=".22"
            :stroke="focus?.color" stroke-width=".8" :x="x(w.startUs)" y="18" :width="x(w.endUs) - x(w.startUs)" height="88" />
          <polyline v-for="axis in axes" :key="axis.key" :points="voltage(trace.samples, axis.key)" :stroke="axis.color" />
        </g>
      </svg>
    </div>
  </div>
</template>

<style scoped>
.plots { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; padding: 0 0 8px; }
.time { grid-template-columns: minmax(0, 1fr); }
.plot { position: relative; }
b { position: absolute; top: 4px; left: 4px; }
b, .eye { font: 600 12px var(--font-mono); }
.plot > svg { display: block; width: 100%; font: 11px var(--font-mono); fill: var(--text-muted); }
polyline { fill: none; stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round; vector-effect: non-scaling-stroke; }
.path { opacity: .65; }
.exposure polyline { stroke-width: 3.5; }
.plot :deep(.pos-marker) { display: none; }
.blank :deep(.pos-rail) { visibility: hidden; }
</style>
