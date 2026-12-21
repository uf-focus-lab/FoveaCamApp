<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed, ref } from "vue";
import type { Session } from "@lib/orchestrator/client";
import UiIcon from "@src/ui/UiIcon.vue";
import UiPosView from "@src/ui/UiPosView.vue";
import type { MultiFoveaContract } from "./contract";
import { mirrors, useMirrorScope } from "./mirror-paths";
import { scopeLimit, timeTraces, xyTraces, type Box } from "./mirror-scope";

const props = defineProps<{ session: Session<MultiFoveaContract>; focus?: { id: string; color: string } }>();
const scope = useMirrorScope(props.session);
const showTime = ref(true);
const limit = computed(() => scopeLimit(scope.value));
const box: Box = { x: 38, y: 18, width: 332, height: 88 };
const axes = [{ key: "x", color: "#68b8f7" }, { key: "y", color: "#efb763" }] as const;
const plots = computed(() => mirrors.map(({ eye, color, label }) => {
  const s = scope.value;
  return { eye, color, label,
    xy: s && xyTraces(s, eye, props.focus?.id),
    time: s && timeTraces(s, eye, limit.value, box, props.focus?.id) };
}));
const ink = (w: { focus: boolean; ok: boolean }) => !w.ok ? "var(--danger)" : w.focus ? props.focus?.color : "var(--text-muted)";
const ms = (us: number) => (us / 1000).toFixed(2);
const windowTitle = (w: { openUs: number; closeUs: number; ok: boolean }) =>
  ms(w.openUs) + "–" + ms(w.closeUs) + " ms" + (w.ok ? "" : " · not Ok");
</script>

<template>
  <section class="paths" aria-label="Mirror paths" :class="{ blank: !scope }">
    <div class="pads">
      <div v-for="{ eye, color, label, xy } in plots" :key="eye" class="pad" :data-eye="eye">
        <b :style="{ color }">{{ eye }}</b>
        <UiPosView :pos="{ x: 0, y: 0 }" :lim="limit" :label="label" :color="color" :interactive="false">
          <template v-if="xy">
            <path class="command" :d="xy.command" :stroke="color" />
            <path class="mirror" :d="xy.mirror" :stroke="color" />
            <g v-for="(w, i) in xy.windows" :key="i" class="exposure" :class="{ focus: w.focus }" :color="ink(w)">
              <path :d="w.exposed" stroke="currentColor" />
              <circle v-if="w.intended" :cx="w.intended.x" :cy="w.intended.y" :r="limit * .035" fill="currentColor" />
            </g>
          </template>
        </UiPosView>
      </div>
    </div>
    <div class="path-tools">
      <button class="disclosure" type="button" :aria-expanded="showTime" @click="showTime = !showTime">
        <UiIcon :name="showTime ? 'chevron-down' : 'chevron-right'" /> V / t
      </button>
      <small title="Full scale · tour loop">±{{ limit }} V · {{ scope ? ms(scope.spanUs) : "—" }} ms</small>
    </div>
    <template v-if="showTime">
      <svg v-for="{ eye, color, label, time } in plots" :key="eye" viewBox="0 0 384 128" role="img"
        :aria-label="label + ' over time'" :data-eye="eye">
        <text x="5" y="12" class="eye" :fill="color">{{ eye }}</text>
        <text x="30" y="12" text-anchor="end">V</text>
        <g v-for="({ key, color: axisInk }, i) in axes" :key="key" :transform="'translate(' + (40 + 35 * i) + ' 8)'">
          <path d="M0 0h12" :stroke="axisInk" stroke-width="2" />
          <text x="16" y="4">{{ key.toUpperCase() }}</text>
        </g>
        <g transform="translate(118 8)" class="key"><title>Commanded</title>
          <path d="M0 0h12" stroke="currentColor" stroke-dasharray="2 2" /></g>
        <g transform="translate(136 8)" class="key"><title>Modelled mirror</title>
          <path d="M0 0h12" stroke="currentColor" stroke-width="2" /></g>
        <rect :x="box.x" :y="box.y" :width="box.width" :height="box.height" rx="2" fill="var(--bg-canvas)" />
        <g v-for="i in 5" :key="i">
          <path :d="'M38 ' + (18 + (i-1)*22) + 'h332'" :stroke="i === 3 ? '#ffffff42' : '#ffffff1a'" />
          <path :d="'M' + (38 + (i-1)*83) + ' 18v88'" stroke="#ffffff1a" />
          <text x="32" :y="22 + (i-1)*22" text-anchor="end">{{ (3-i) * limit / 2 }}</text>
          <text v-if="scope" :x="38 + (i-1)*83" y="121" :text-anchor="i === 5 ? 'end' : 'middle'">{{ +(scope.spanUs * (i-1) / 4000).toFixed(1) }}</text>
        </g>
        <text x="8" y="121">ms</text>
        <g v-if="time">
          <rect v-for="(w, i) in time.windows" :key="i" class="window" :class="{ focus: w.focus }" :color="ink(w)"
            :x="w.x" :y="box.y" :width="w.width" :height="box.height">
            <title>{{ windowTitle(w) }}</title>
          </rect>
          <template v-for="axis in axes" :key="axis.key">
            <path class="command" :d="time.command[axis.key]" :stroke="axis.color" />
            <path class="mirror" :d="time.mirror[axis.key]" :stroke="axis.color" />
            <template v-for="(w, i) in time.windows" :key="i">
              <path v-if="w.intended" class="intended" :d="'M' + w.x + ' ' + w.intended[axis.key] + 'h' + w.width"
                :stroke="axis.color" />
            </template>
          </template>
        </g>
      </svg>
    </template>
  </section>
</template>

<style scoped>
.paths { border-bottom: 1px solid var(--border-strong); padding-top: 8px; }
.pads { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.pad { position: relative; }
b { position: absolute; top: 4px; left: 4px; z-index: 1; }
b, .eye { font: 600 12px var(--font-mono); }
svg[data-eye] { display: block; width: 100%; font: 11px var(--font-mono); fill: var(--text-muted); color: var(--text-muted); }
path { fill: none; stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round; vector-effect: non-scaling-stroke; }
.command { stroke-width: 1; stroke-dasharray: 2 3; opacity: .7; }
.pad .mirror { opacity: .65; }
.exposure path { stroke-width: 3.5; opacity: .55; }
.exposure.focus path { opacity: 1; }
.window { fill: currentColor; fill-opacity: .1; stroke: currentColor; stroke-opacity: .35; stroke-width: .8; }
.window.focus { fill-opacity: .24; stroke-opacity: 1; }
.intended { stroke-width: 2.5; stroke-linecap: butt; opacity: .9; }
.pad :deep(.pos-marker) { display: none; }
.blank .pad :deep(.pos-rail) { visibility: hidden; }
.path-tools, .disclosure { display: flex; align-items: center; gap: 6px; }
.path-tools { justify-content: space-between; min-height: 28px; }
.disclosure { cursor: pointer; border: 0; background: none; padding: 0 2px;
  font: inherit; font-size: 11px; font-weight: 600; color: var(--text-strong); }
.disclosure svg { width: 12px; height: 12px; color: var(--text-muted); }
small { color: var(--text-muted); font: 11px var(--font-mono); font-variant-numeric: tabular-nums; }
</style>
