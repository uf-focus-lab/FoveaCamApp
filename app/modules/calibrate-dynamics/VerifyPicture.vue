<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { ROLE } from "@lib/camera-config";
import { computed } from "vue";
import FrameView from "@src/components/FrameView.vue";
import StateGlyph from "@src/components/StateGlyph.vue";
import { pairedText, spreadWorse, VERIFY_SPREAD_PCT, VERIFY_WORSE_PP, VERIFY_WORSE_SIGMA, zoomed, type VerifyPicture, type VerifyRing, type VerifyView } from "./procedure";
import { VERIFY_VERDICT } from "./step-causes";
import { EYE_COLOR, rateDash, stepFrame, stretch, type DynamicsSession } from "./step-frame";
import type { Bounded } from "core/Motion";
import type { Record2 } from "./contract";
import { LIVE_AXES, type LiveEye } from "./study";

const props = defineProps<{ session: DynamicsSession; picture: VerifyPicture | null; eyes: readonly LiveEye[];
  /** The controller's records now, and the records Verify flew. */
  stored: Partial<Record<LiveEye, Record2>> | null; flown: Partial<Record<LiveEye, Record2>> | null;
  /** The controller's records when the run started: what the flown list compares against. */
  runStored?: Partial<Record<LiveEye, Record2>> | null;
  /** The choices changed since Verify flew: the picture shows the set that no longer stands. */
  stale: boolean }>();

const PARAMS = [
  { key: "resonanceHz", label: "f₀", digits: 1, scale: 1, unit: "Hz" },
  { key: "q", label: "Q", digits: 1, scale: 1, unit: "" },
  { key: "delayUs", label: "τ", digits: 0, scale: 1, unit: "µs" },
  { key: "gainRadPerVolt", label: "g", digits: 3, scale: 1000, unit: "mrad/V" },
] as const;
const valueOf = (b: Bounded) => typeof b === "number" ? b : b.value;
/** Per axis, each parameter the flown record changes against the stored one: stored → flown. */
function changes(eye: LiveEye) {
  const flown = props.flown?.[eye], stored = (props.runStored === undefined ? props.stored : props.runStored)?.[eye];
  if (!flown) return [];
  return LIVE_AXES.map(axis => {
    const params = PARAMS.flatMap(p => {
      const now = valueOf(flown[axis][p.key] as Bounded) * p.scale;
      const was = stored ? valueOf(stored[axis][p.key] as Bounded) * p.scale : null;
      return was !== null && was.toFixed(p.digits) === now.toFixed(p.digits) ? []
        : [{ label: p.label, was: was === null ? "—" : was.toFixed(p.digits), now: now.toFixed(p.digits),
          title: `${p.label} · stored ${was === null ? "none" : was.toFixed(p.digits)} → flown ${now.toFixed(p.digits)} ${p.unit}` }];
    });
    return { axis, params };
  });
}

const verdicts = VERIFY_VERDICT;
const rates = computed(() => props.picture?.frequencies ?? []);
const dash = (hz: number) => ({ strokeDasharray: rateDash(rates.value.indexOf(hz)) });
const rotate = (r: VerifyRing) => `rotate(${r.angleRad * 180 / Math.PI} ${r.x} ${r.y})`;
/** Rings in the published picture: the zoomed window, or the whole frame. */
function place(view: VerifyView, r: VerifyRing): VerifyRing {
  const k = view.zoom ? view.zoom.outWidth / view.zoom.width : view.scale;
  const c = view.zoom ? zoomed(view.zoom, r) : { x: r.x * k, y: r.y * k };
  return { ...r, ...c, a: r.a * k, b: r.b * k, radiusPx: r.radiusPx * k };
}
/** Where a ring's label sits: outside it, spread around by rate so labels never overlap. */
const label = (r: VerifyRing, i: number) => {
  const angle = -Math.PI / 4 + i * 0.5;
  return { x: r.x + (r.a + 10) * Math.cos(angle), y: r.y + (r.a + 10) * Math.sin(angle) };
};
/** Spread meter: after and before against the pass line, 0…2× pass; what lies past it stands at the end. */
function meter(view: VerifyView | null) {
  if (!view) return null;
  const top = 2 * VERIFY_SPREAD_PCT;
  const at = (v: number | null) => v === null ? null : Math.min(100, 100 * v / top);
  return { after: at(view.spreadPct), before: at(view.beforeSpreadPct), pass: at(VERIFY_SPREAD_PCT)! };
}
const panels = computed(() => props.eyes.map(eye => {
  const raw = props.picture?.eyes[eye] ?? null;
  const view = raw && { ...raw, after: raw.after.map(r => place(raw, r)), before: raw.before.map(r => place(raw, r)) };
  const rings = view?.after ?? [];
  const missing = view && rings.length ? rates.value.filter(hz => !rings.some(r => r.hz === hz)) : [];
  const mean = (f: (r: VerifyRing) => number) => rings.reduce((s, r) => s + f(r), 0) / rings.length;
  const placeholder = missing.length ? { x: mean(r => r.x), y: mean(r => r.y), r: mean(r => r.radiusPx) } : null;
  const state = !view || props.stale ? "idle" as const : view.verdict === "ok" ? "ok" as const : "fault" as const;
  return { eye, view, missing, placeholder, state, meter: meter(raw), mat: stepFrame(props.session, "verify" + eye), changes: changes(eye) };
}));
/** A Verify flown with earlier choices judges nothing: its marks clear until Retry flies the new set. */
const regressed = (view: VerifyView | null) => !!view && !props.stale && props.picture?.before === "stored" && spreadWorse(view);
/** The paired difference, compact: "Δ +0.8±0.4" for this flight, "Δ̄7 +0.1±0.2" averaged over seven of the same records. */
const delta = (view: VerifyView | null) => view?.paired
  ? ((view.paired.flights ?? 1) > 1 ? "Δ̄" + view.paired.flights : "Δ") + " " + (view.paired.diffPct >= 0 ? "+" : "−") + Math.abs(view.paired.diffPct).toFixed(1) + "±" + view.paired.sdPct.toFixed(1) : "";
const sd = (v: number | null | undefined) => v === null || v === undefined ? "" : "±" + v.toFixed(1);
const pairedTitle = (view: VerifyView | null) => view?.paired
  ? `${view.paired.diffPct > 0 ? "Wider" : "Narrower"} than with the stored records, flown rate by rate in turn: ${pairedText(view.paired)}`
  : "Wider than before, beyond both spreads' scatter";
const beforeTitle = computed(() => props.picture?.before === "stored" ? "Before: the controller's records" : "Before: uncompensated");
const ratio = computed(() => { const [h, w] = panels.value.find(v => v.mat)?.mat?.shape ?? [3, 4]; return w! / h!; });
</script>

<template>
  <section class="verify" :style="{ '--ratio': ratio }" :class="`n${eyes.length}`" aria-label="Verify">
    <figure v-for="p in panels" :key="p.eye" :class="p.state">
      <figcaption>
        <span class="text-caption">{{ ROLE[p.eye] }}</span>
        <StateGlyph :state="p.state" :title="p.view ? (stale ? 'Flew the earlier choices · Retry flies the new set' : p.view.verdict === 'ok' ? 'Rings agree' : verdicts[p.view.verdict]) : undefined" />
        <span class="readouts" :class="{ hidden: !p.view, stale }">
          <svg class="meter" viewBox="0 0 160 14" preserveAspectRatio="none" role="img"
            :aria-label="`Spread after ${p.view?.spreadPct?.toFixed(1) ?? '—'}%, before ${p.view?.beforeSpreadPct?.toFixed(1) ?? '—'}%, pass ≤ ${VERIFY_SPREAD_PCT}%`">
            <title>{{ `Ring radius spread · after ${p.view?.spreadPct?.toFixed(1) ?? '—'}% (bar) · ${beforeTitle.toLowerCase()} ${p.view?.beforeSpreadPct?.toFixed(1) ?? '—'}% (◇) · pass ≤ ${VERIFY_SPREAD_PCT}%` }}</title>
            <template v-if="p.meter">
              <rect class="track" x="0" y="3" width="160" height="8" />
              <rect v-if="p.meter.after !== null" :class="['m-after', p.state]" x="0" y="3" :width="Math.max(1.5, 1.6 * p.meter.after)" height="8" />
              <rect v-if="regressed(p.view) && p.meter.after !== null && p.meter.before !== null" class="m-wider" :x="1.6 * p.meter.before" y="3"
                :width="Math.max(0, 1.6 * (p.meter.after - p.meter.before))" height="8" />
              <line class="pass" :x1="1.6 * p.meter.pass" :x2="1.6 * p.meter.pass" y1="0" y2="14" />
              <path v-if="p.meter.before !== null" class="m-before"
                :d="`M${1.6 * p.meter.before} 0l3.5 3.5l-3.5 3.5l-3.5 -3.5Z`" />
            </template>
          </svg>
          <strong :class="['after', p.state]" :title="`Ring radius spread with the new records, ± its standard error from the rings' scatter · pass ≤ ${VERIFY_SPREAD_PCT}%`">
            {{ p.view?.spreadPct?.toFixed(1) ?? '—' }}<small class="sd">{{ sd(p.view?.spreadSdPct) }}</small>% <small>/ {{ VERIFY_SPREAD_PCT }}</small></strong>
          <small class="before" :title="beforeTitle + ' · ring radius spread ± its standard error'">◇ {{ p.view?.beforeSpreadPct?.toFixed(1) ?? '—' }}<span
            class="sd">{{ sd(p.view?.beforeSpreadSdPct) }}</span>%</small>
          <small class="paired" :class="{ hidden: !p.view?.paired || stale, worse: regressed(p.view) }"
            :title="(p.view?.paired ? pairedTitle(p.view) : '') + ' · worse beyond max(' + VERIFY_WORSE_PP + ', ' + VERIFY_WORSE_SIGMA + ' σ)'">{{ delta(p.view) }}</small>
        </span>
      </figcaption>
      <dl class="changes" :class="{ stale }" :title="stale ? 'Flew the earlier choices · Retry flies the new set'
        : props.picture?.before === 'stored' ? 'Flown against the controller’s records: stored → flown' : 'Flown records'">
        <div v-for="c in p.changes" :key="c.axis" :class="{ same: !c.params.length }">
          <dt>{{ c.axis.toUpperCase() }}</dt>
          <dd v-if="!c.params.length" title="Flown as stored">=</dd>
          <dd v-for="v in c.params" :key="v.label" :title="v.title">{{ v.label }} <s>{{ v.was }}</s>→<b>{{ v.now }}</b></dd>
        </div>
      </dl>
      <FrameView class="frame" :mat="p.mat" :stages="{ range: stretch(p.mat) }" :fullscreen="false" :info="false" :theme="EYE_COLOR[p.eye]">
        <g v-if="p.view" class="overlay">
          <ellipse v-for="r in p.view.before" :key="'b' + r.hz" class="before" :cx="r.x" :cy="r.y" :rx="r.a" :ry="r.b"
            :transform="rotate(r)" />
          <ellipse v-for="r in p.view.after" :key="'a' + r.hz" class="after" :cx="r.x" :cy="r.y" :rx="r.a" :ry="r.b"
            :transform="rotate(r)" :style="{ stroke: EYE_COLOR[p.eye], ...dash(r.hz) }" />
          <text v-for="(r, i) in p.view.after" :key="'t' + r.hz" :x="label(r, i).x" :y="label(r, i).y" dy=".35em"
            :style="{ fill: EYE_COLOR[p.eye] }">{{ r.hz }}</text>
          <circle v-if="p.placeholder" class="placeholder" :cx="p.placeholder.x" :cy="p.placeholder.y" :r="p.placeholder.r" />
        </g>
        <template #empty><span class="empty"><StateGlyph state="idle" :size="16" /></span></template>
      </FrameView>
      <p class="foot">
        <span class="rates">
          <span v-for="hz in rates" :key="hz" :class="{ missing: p.missing.includes(hz) }"
            :title="(p.missing.includes(hz) ? hz + ' Hz · no ring' : hz + ' Hz ring') + ' · dashed grey: ' + beforeTitle.toLowerCase()"><svg
              class="swatch" viewBox="0 0 18 6" aria-hidden="true"><line x1="0" y1="3" x2="18" y2="3"
              :style="{ stroke: EYE_COLOR[p.eye], ...dash(hz) }" /></svg>{{ hz }}</span>
        </span>
        <span class="reason">{{ p.view && p.view.verdict !== 'ok' ? verdicts[p.view.verdict] + (p.missing.length ? ' · ' + p.missing.join(', ') + ' Hz' : '') : '' }}</span>
      </p>
    </figure>
  </section>
</template>

<style scoped>
/* As wide as the page allows and no higher than it leaves: a picture's box is its picture. */
.verify { --caption: var(--h-caption); --beside: calc(var(--caption) + 3 * var(--sp-6) + 3 * var(--h-table-row)); --picture: calc((100cqh - var(--beside)) * var(--ratio));
  display: grid; justify-content: start; align-content: start; gap: var(--sp-8); }
.hidden { visibility: hidden; }
/* A column is never narrower than the one line of its caption, however low the picture. */
.n1 { grid-template-columns: minmax(0, max(var(--picture), 70ch)); }
.n2 { grid-template-columns: repeat(2, minmax(0, max(var(--picture), 70ch))); }
figure { margin: 0; min-width: 0; min-height: 0; display: grid; gap: var(--sp-6); }
/* Two lines always: one per axis, filled or not. */
.changes { margin: 0; display: grid; grid-auto-rows: var(--h-table-row); min-height: calc(2 * var(--h-table-row)); font-variant-numeric: tabular-nums; color: var(--text-strong); }
.changes > div { display: flex; gap: var(--sp-8); white-space: nowrap; overflow: hidden; }
.changes dt { color: var(--text-muted); inline-size: 1.5ch; }
.changes dd { margin: 0; }
.changes .same dd { color: var(--text-muted); }
.changes s { color: var(--text-muted); text-decoration: none; }
.changes b { font-weight: var(--fw-strong); }
figcaption { display: flex; align-items: center; gap: var(--sp-6); block-size: var(--caption); padding-inline-end: var(--sp-4); min-width: 0; white-space: nowrap; }
.foot { margin: 0; display: flex; align-items: center; gap: var(--sp-12); min-width: 0; white-space: nowrap; }
.paired { min-width: 14ch; color: var(--text-muted); }
.paired.worse { color: var(--warn); font-weight: var(--fw-strong); }
.readouts.stale > * { opacity: .45; text-decoration: line-through; }
.rates { display: flex; gap: var(--sp-8); flex: none; color: var(--text-muted); font-variant-numeric: tabular-nums; }
.rates > span { display: inline-flex; align-items: center; gap: var(--sp-4); }
.rates .missing { text-decoration: line-through; color: var(--danger-text); }
.swatch { inline-size: 18px; block-size: 6px; overflow: visible; }
.swatch line { stroke-width: 1.5px; }
figcaption > :not(.readouts) { flex: none; }
.readouts { flex: 1; min-width: 0; display: flex; align-items: center; justify-content: end; gap: var(--sp-8); font-variant-numeric: tabular-nums; }
.readouts small { font-size: var(--fs-label); }
.readouts > :not(.meter) { flex: none; }
.readouts .after { min-width: 14ch; text-align: right; }
.readouts .sd { font-size: var(--fs-label); color: var(--text-muted); font-weight: var(--fw-text); }
.readouts .worse { color: var(--warn); }
.changes.stale { opacity: .45; text-decoration: line-through; }
.readouts .after.fault { color: var(--danger-text); }
.readouts .before { min-width: 12ch; color: var(--text-muted); }
.meter { flex: 0 1 var(--w-slider-min); min-inline-size: var(--w-label); margin-inline-start: var(--sp-4); height: var(--h-table-row); overflow: visible; }
.meter .track { fill: var(--tint-2); }
.meter .m-before { fill: none; stroke: var(--text); stroke-width: 1px; }
.meter .m-after { fill: var(--ok); }
.meter .m-after.fault { fill: var(--danger); }
.meter .m-after.idle { fill: var(--text-muted); }
.meter .m-wider { fill: var(--warn); }
.meter .pass { stroke: var(--text); stroke-width: 1.5px; }
.meter > * { vector-effect: non-scaling-stroke; }
/* Two pictures leave a caption no room for them: they take a line of their own. */
@media (max-width: 1000px) {
  .verify { --caption: calc(2 * var(--h-caption)); }
  figcaption { flex-wrap: wrap; gap: 0 var(--sp-6); align-content: start; }
  figcaption > * { block-size: var(--h-caption); line-height: var(--h-caption); }
  .readouts { flex: 0 0 100%; }
}
.frame { height: auto !important; max-inline-size: var(--picture); aspect-ratio: var(--ratio); margin: 0 !important; background: var(--bg-canvas); }
.empty { position: absolute; inset: 0; display: grid; place-items: center; }
.overlay { pointer-events: none; fill: none; }
.overlay * { vector-effect: non-scaling-stroke; }
.overlay ellipse { stroke-width: 1px; }
.overlay .before { stroke: var(--text-muted); stroke-dasharray: 4 4; opacity: .8; }
.placeholder { stroke: var(--danger); stroke-width: 1.5px; stroke-dasharray: 2 4; }
text { font: var(--fs-title) var(--font-mono); stroke: none; }
.reason { flex: 1; min-width: 0; min-height: var(--h-table-row); overflow: hidden; text-overflow: ellipsis; color: var(--danger-text); }
</style>
