<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import UiCameraMark from "@src/ui/UiCameraMark.vue";
import { computed, onMounted, onUnmounted, ref } from "vue";
import type { Session } from "@lib/orchestrator/client";
import UiButton from "@src/ui/UiButton.vue";
import UiPosView from "@src/ui/UiPosView.vue";
import MotionStatusTag from "@src/components/MotionStatusTag.vue";
import { useOutputOff } from "@src/components/controller-session";
import type { MultiFoveaContract } from "./contract";
import { mirrors, useMirrorScope } from "./mirror-paths";
import { scopeLimit, timeTraces, xyTraces, type Box } from "./mirror-scope";

const props = defineProps<{ session: Session<MultiFoveaContract>; focus?: { id: string; color: string };
  /** Whose windows they are. */ targets?: readonly { id: string; number: number; color: string }[] }>();
const root = ref<HTMLElement>();
const onScreen = ref(true);
const pageShown = ref(typeof document === "undefined" || document.visibilityState === "visible");
const scope = useMirrorScope(props.session, () => onScreen.value && pageShown.value);
const showTime = ref(true);
/** Round steps, at most five of them, over a loop of any length. */
const ticks = computed(() => {
  const span = (scope.value?.spanUs ?? 0) / 1000;
  if (!span) return [];
  const rough = span / 5, power = 10 ** Math.floor(Math.log10(rough));
  const step = power * [1, 2, 5, 10].find(k => k * power >= rough)!;
  return Array.from({ length: Math.floor(span / step) + 1 }, (_, i) => ({ at: i * step / span, text: String(+(i * step).toPrecision(6)) }));
});
const off = useOutputOff();
let observer: IntersectionObserver | undefined;
const pageVisibility = () => { pageShown.value = document.visibilityState === "visible"; };
onMounted(() => {
  document.addEventListener("visibilitychange", pageVisibility);
  if (!root.value || typeof IntersectionObserver === "undefined") return;
  observer = new IntersectionObserver(([entry]) => { onScreen.value = entry.isIntersecting; });
  observer.observe(root.value);
});
onUnmounted(() => { observer?.disconnect(); document.removeEventListener("visibilitychange", pageVisibility); });
const limit = computed(() => scopeLimit(scope.value));
const origin = { x: 0, y: 0 };
/** The drawing's own units: it is stretched to its place. */
const box: Box = { x: 0, y: 0, width: 332, height: 88 };
const axes = [{ key: "x", color: "#68b8f7" }, { key: "y", color: "#efb763" }] as const;
const plots = computed(() => mirrors.map(({ eye, color, label }) => {
  const s = scope.value;
  return { eye, color, label,
    xy: s && xyTraces(s, eye, props.focus?.id),
    time: s && showTime.value ? timeTraces(s, eye, limit.value, box, props.focus?.id) : null };
}));
const badges = computed(() => new Map(props.targets?.map(target => [target.id, target])));
const ink = (w: { focus: boolean; ok: boolean }) => !w.ok ? "var(--danger-text)" : w.focus ? props.focus?.color : "var(--text-muted)";
const ms = (us: number) => (us / 1000).toFixed(2);
const volts = (p: { x: number; y: number }) => p.x.toFixed(2) + ", " + p.y.toFixed(2) + " V";
const windowTitle = (w: { openUs: number; closeUs: number; status: string; volts: { x: number; y: number } | null }) =>
  [ms(w.openUs) + "–" + ms(w.closeUs) + " ms", w.volts && "Aim " + volts(w.volts), w.status].filter(Boolean).join(" · ");
</script>

<template>
  <section ref="root" class="paths" aria-label="Mirror paths" :class="{ blank: !scope }">
    <div class="pads">
      <div v-for="{ eye, color, label, xy } in plots" :key="eye" class="pad" :data-eye="eye">
        <UiCameraMark class="eye" :role="eye" />
        <UiPosView :pos="xy?.cursor ?? origin" :lim="limit" :label="label" :color="color" :interactive="false" bare :idle="!!off">
          <template v-if="xy">
            <path class="command" :d="xy.command" :stroke="color" />
            <path class="mirror" :d="xy.mirror" :stroke="color" />
            <g v-for="(w, i) in xy.windows" :key="i" class="exposure" :class="{ focus: w.focus, failed: !w.ok }" :color="ink(w)">
              <path :d="w.exposed" stroke="currentColor" />
              <circle v-if="w.intended" :cx="w.intended.x" :cy="w.intended.y" :r="limit * .035" fill="currentColor" />
            </g>
          </template>
          <template v-if="off" #note><MotionStatusTag :status="off" /></template>
        </UiPosView>
        <span v-if="xy?.cursor" class="at" title="Modelled mirror">{{ volts(xy.cursor) }}</span>
      </div>
      <slot />
    </div>
    <div class="path-tools">
      <UiButton class="disclosure" variant="quiet" :icon="showTime ? 'chevron-down' : 'chevron-right'" title="Volts over time"
        :aria-expanded="showTime" @click="showTime = !showTime">V / t</UiButton>
      <span v-if="showTime" class="legend">
        <span v-for="{ key, color } in axes" :key="key"><i :style="{ color }" />{{ key.toUpperCase() }}</span>
        <span title="Commanded"><i class="dashed" />cmd</span><span title="Modelled mirror"><i />mirror</span>
      </span>
      <small title="Full scale · tour loop">{{ scope ? (showTime ? "" : "±" + limit + " V · ") + (scope.spanUs / 1000).toFixed(1) + " ms" : "—" }}</small>
    </div>
    <div v-if="showTime" class="time">
      <div v-for="{ eye, color, label, time } in plots" :key="eye" class="plot" :data-eye="eye">
        <span class="volts"><i v-for="i in 3" :key="i">{{ scope ? (2 - i) * limit : "" }}</i></span>
        <div class="drawing"><svg :viewBox="`0 0 ${box.width} ${box.height}`" preserveAspectRatio="none" role="img" :aria-label="label + ' over time'">
          <g v-for="i in 5" :key="i">
            <path :d="`M0 ${(i - 1) * box.height / 4}h${box.width}`" :stroke="i === 3 ? '#ffffff42' : '#ffffff1a'" />
          </g>
          <path v-for="t in ticks" :key="t.at" :d="`M${t.at * box.width} 0v${box.height}`" stroke="#ffffff1a" />
          <g v-if="time">
            <rect v-for="(w, i) in time.windows" :key="i" class="window" :class="{ focus: w.focus, failed: !w.ok }" :color="ink(w)"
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
        <!-- Each window's target; the drawing is stretched, so its text is not in it. -->
        <div class="numbers" aria-hidden="true"><template v-for="(w, i) in time?.windows ?? []" :key="i"><b v-if="badges.get(w.id)"
          :style="{ insetInlineStart: `${100 * (w.x + w.width / 2) / box.width}%`, color: badges.get(w.id)!.color }">{{ badges.get(w.id)!.number }}</b></template></div>
        <div v-if="eye === 'R'" class="ticks" aria-hidden="true"><span v-for="t in ticks" :key="t.at" :style="{ insetInlineStart: `${100 * t.at}%` }">{{ t.text }}</span></div></div>
        <UiCameraMark class="eye" :role="eye" />
      </div>
    </div>
  </section>
</template>

<style scoped>
.paths { display: flex; flex-direction: column; border-bottom: 1px solid var(--border); padding-top: var(--sp-4); }
.pads { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)) var(--w-label); gap: var(--sp-8); }
.pad { position: relative; }
.eye { position: absolute; z-index: 1; pointer-events: none; }
/* Inside the corners of the pad. */
.pad > .eye { inset: var(--sp-4) auto auto var(--sp-6); }
.at { position: absolute; inset: auto var(--sp-6) var(--sp-4) auto; color: var(--text-muted); font: var(--fs-label)/var(--h-table-row) var(--font-mono); font-variant-numeric: tabular-nums; pointer-events: none; }
.plot > .eye { inset-inline-end: var(--sp-4); }
/* Both share one axis of time. Their height depends on the panel alone, so that the controls under them stand still:
   they halve what the feeds (4:3), the pads (square), the rows between and the controls of the fullest target leave. */
.time { --rest: calc(18 * var(--h-row)); --plot: clamp(calc(2 * var(--h-row)), (100cqb - 7 / 8 * 100cqi - var(--rest)) / 2, calc(9 * var(--h-row))); display: flex; flex-direction: column; gap: var(--sp-4);
  color: var(--text-muted); font: var(--fs-label)/var(--h-table-row) var(--font-mono); font-variant-numeric: tabular-nums; }
.plot { display: flex; gap: var(--sp-4); }
.plot { position: relative; block-size: var(--plot); }
.numbers { position: absolute; inset: 0 0 auto; pointer-events: none; }
.numbers b { position: absolute; transform: translateX(-50%); line-height: var(--h-table-row); text-shadow: 0 0 3px var(--bg-canvas); }
.drawing { position: relative; flex: 1; min-width: 0; }
.drawing svg { display: block; width: 100%; height: 100%; background: var(--bg-canvas); }
.volts { flex: none; display: flex; justify-content: space-between; flex-direction: column; width: 4ch; text-align: end; line-height: 1; }
.volts i { font-style: normal; }
/* Along the foot of the lower plot, each at its line. */
.ticks { position: absolute; inset: auto 0 0; overflow-x: clip; pointer-events: none; }
.ticks span { position: absolute; inset-block-end: 0; padding-inline-start: var(--sp-2); line-height: 1; text-shadow: 0 0 3px var(--bg-canvas); }
path { fill: none; stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round; vector-effect: non-scaling-stroke; }
.command { stroke-width: 1; stroke-dasharray: 2 3; opacity: .7; }
.pad .mirror { opacity: .65; }
.exposure path { stroke-width: 3.5; opacity: .55; }
.exposure.focus path { opacity: 1; }
.window { fill: currentColor; fill-opacity: .1; stroke: currentColor; stroke-opacity: .35; stroke-width: .8; vector-effect: non-scaling-stroke; }
.window.focus { fill-opacity: .24; stroke-opacity: 1; }
.window.failed { fill-opacity: .2; stroke-opacity: 1; stroke-dasharray: 3 2; }
.exposure.failed path { opacity: 1; stroke-dasharray: .5 5; }
.intended { stroke-width: 2.5; stroke-linecap: butt; opacity: .9; }
.pad :deep(.pos-marker) { display: none; }
.path-tools { flex: none; display: flex; align-items: center; gap: var(--sp-12); min-height: var(--h-control); }
.disclosure { padding: 0 var(--sp-4); }
.legend { display: flex; align-items: center; gap: var(--sp-8); color: var(--text-muted); font: var(--fs-label) var(--font-mono); }
.legend > span { display: flex; align-items: center; gap: var(--sp-4); }
.legend i { width: 12px; border-block-start: 2px solid currentColor; }
.legend .dashed { border-block-start: 1px dashed currentColor; }
small { margin-inline-start: auto; white-space: nowrap; color: var(--text-muted); font: var(--fs-label) var(--font-mono); font-variant-numeric: tabular-nums; }
</style>
