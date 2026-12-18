<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed } from "vue";
import FrameView from "@src/components/FrameView.vue";
import StateGlyph from "@src/components/StateGlyph.vue";
import { VERIFY_SPREAD_PCT, type VerifyPicture, type VerifyRing, type VerifyVerdict } from "./procedure";
import { EYE_COLOR, EYE_NAME, rateColor, stepFrame, type DynamicsSession } from "./step-frame";
import type { LiveEye } from "./study";

const props = defineProps<{ session: DynamicsSession; picture: VerifyPicture | null; eyes: readonly LiveEye[] }>();

const verdicts: Record<VerifyVerdict, string> = { ok: "", spread: "Rings differ", missing: "Ring missing", refused: "Drive refused" };
const rates = computed(() => props.picture?.frequencies ?? []);
const style = (hz: number) => {
  const i = Math.max(0, rates.value.indexOf(hz));
  return { stroke: rateColor(i, rates.value.length), strokeWidth: 1.25 + i * 0.75 + "px" };
};
const rotate = (r: VerifyRing) => `rotate(${r.angleRad * 180 / Math.PI} ${r.x} ${r.y})`;
/** Where the 0° point of a ring lands, for its rate label. */
const zero = (r: VerifyRing) => ({ x: r.x + r.a * Math.cos(r.angleRad) + 4, y: r.y + r.a * Math.sin(r.angleRad) });
const panels = computed(() => props.eyes.map(eye => {
  const view = props.picture?.eyes[eye] ?? null;
  const rings = view?.after ?? [];
  const missing = view && rings.length ? rates.value.filter(hz => !rings.some(r => r.hz === hz)) : [];
  const mean = (f: (r: VerifyRing) => number) => rings.reduce((s, r) => s + f(r), 0) / rings.length;
  const placeholder = missing.length ? { x: mean(r => r.x), y: mean(r => r.y), r: mean(r => r.radiusPx) } : null;
  const state = !view ? "idle" as const : view.verdict === "ok" ? "ok" as const : "fault" as const;
  return { eye, view, missing, placeholder, state, mat: stepFrame(props.session, "verify" + eye) };
}));
const beforeTitle = computed(() => props.picture?.before === "stored" ? "Before: the controller's records" : "Before: uncompensated");
</script>

<template>
  <section class="verify" :class="`n${eyes.length}`" aria-label="Verify">
    <figure v-for="p in panels" :key="p.eye" :class="p.state">
      <figcaption>
        <strong :style="{ color: EYE_COLOR[p.eye] }">{{ EYE_NAME[p.eye] }}</strong>
        <span class="rates">
          <span v-for="(hz, i) in rates" :key="hz" :class="{ missing: p.missing.includes(hz) }"
            :style="{ color: rateColor(i, rates.length) }" :title="p.missing.includes(hz) ? hz + ' Hz · no ring' : hz + ' Hz'">
            <svg width="16" height="8" aria-hidden="true"><line x1="1" y1="4" x2="15" y2="4" :style="style(hz)" /></svg>{{ hz }}
          </span>
        </span>
        <span class="readouts">
          <strong class="after" :title="`Ring radius spread with the new records · pass ≤ ${VERIFY_SPREAD_PCT}%`">
            {{ p.view?.spreadPct?.toFixed(1) ?? '—' }}%</strong>
          <span class="before" :title="beforeTitle">{{ p.view?.beforeSpreadPct?.toFixed(1) ?? '—' }}%</span>
        </span>
        <StateGlyph :state="p.state" :title="p.view ? (p.view.verdict === 'ok' ? 'Rings agree' : verdicts[p.view.verdict]) : undefined" />
      </figcaption>
      <FrameView class="frame" :mat="p.mat" :fullscreen="false" :overlay="false" :theme="EYE_COLOR[p.eye]">
        <g v-if="p.view" class="overlay" :transform="`scale(${p.view.scale})`">
          <ellipse v-for="r in p.view.before" :key="'b' + r.hz" class="before" :cx="r.x" :cy="r.y" :rx="r.a" :ry="r.b"
            :transform="rotate(r)" :style="style(r.hz)" />
          <ellipse v-for="r in p.view.after" :key="'a' + r.hz" class="after" :cx="r.x" :cy="r.y" :rx="r.a" :ry="r.b"
            :transform="rotate(r)" :style="style(r.hz)" />
          <text v-for="r in p.view.after" :key="'t' + r.hz" :x="zero(r).x" :y="zero(r).y" :style="{ fill: style(r.hz).stroke }">{{ r.hz }}</text>
          <circle v-if="p.placeholder" class="placeholder" :cx="p.placeholder.x" :cy="p.placeholder.y" :r="p.placeholder.r" />
        </g>
        <template #empty><span class="empty" /></template>
      </FrameView>
      <p class="reason">{{ p.view && p.view.verdict !== 'ok' ? verdicts[p.view.verdict] + (p.missing.length ? ' · ' + p.missing.join(', ') + ' Hz' : '') : '' }}</p>
    </figure>
  </section>
</template>

<style scoped>
.verify { display: grid; gap: 12px; height: 100%; min-height: 0; }
.n1 { grid-template-columns: minmax(0, 1fr); }
.n2 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
figure { margin: 0; min-width: 0; min-height: 0; display: grid; grid-template-rows: auto minmax(0, 1fr) auto; gap: 6px; }
figcaption { display: flex; align-items: center; gap: 10px; }
.rates { display: flex; gap: 8px; font-variant-numeric: tabular-nums; }
.rates > span { display: inline-flex; align-items: center; gap: 3px; }
.rates .missing { text-decoration: line-through; color: var(--danger-text) !important; }
.readouts { margin-left: auto; display: flex; align-items: baseline; gap: 8px; font-variant-numeric: tabular-nums; }
.readouts > * { min-width: 6ch; text-align: right; }
.readouts .before { color: var(--text-muted); border-bottom: 1px dashed currentColor; }
.frame { height: 100% !important; min-height: 0; margin: 0 !important; background: var(--bg-canvas); }
.empty { position: absolute; inset: 0; }
.overlay { pointer-events: none; fill: none; }
.overlay * { vector-effect: non-scaling-stroke; }
.before { stroke-dasharray: 5 4; opacity: .7; }
.placeholder { stroke: var(--danger); stroke-width: 1.5px; stroke-dasharray: 2 4; }
text { font: 11px var(--font-mono); stroke: none; }
.reason { margin: 0; min-height: 1.3em; color: var(--danger-text); }
</style>
