<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed } from "vue";
import FrameView from "@src/components/FrameView.vue";
import StateGlyph from "@src/components/StateGlyph.vue";
import { PATTERN_HZ_TOLERANCE, type PatternDot, type PatternPicture, type PatternVerdict, type PatternView, type Pt } from "./procedure";
import { EYE_COLOR, EYE_NAME, signed, stepFrame, type DynamicsSession } from "./step-frame";
import type { LiveEye } from "./study";

const props = defineProps<{ session: DynamicsSession; picture: PatternPicture | null; eyes: readonly LiveEye[];
  hz: number; dutyPct: number }>();

const verdicts: Record<PatternVerdict, string> = {
  ok: "", clipped: "Clipped", saturated: "Saturated", continuous: "Not flashing", "off-comb": "Off comb",
  "long-dots": "Long dots", missing: "Missing dots", clock: "No pulse clock", still: "Mirror did not move",
  unresolvable: "Dots cannot be parted",
};
function reason(view: PatternView | null) {
  if (!view || view.verdict === "ok") return "";
  const text = verdicts[view.verdict];
  const u = view.unresolved;
  if (!u) return text;
  return text + (u.limit === "travel" ? " · too little travel inside the aim limit"
    : u.suggestedHz ? ` · PWM ≤ ${u.suggestedHz} Hz` : " · sweep too fast");
}
const strips = computed(() => props.eyes.map(eye => {
  const view = props.picture?.eyes[eye] ?? null;
  const ends = view?.ends;
  const length = ends ? Math.hypot(ends[1].x - ends[0].x, ends[1].y - ends[0].y) : 0;
  const along: Pt = ends && length ? { x: (ends[1].x - ends[0].x) / length, y: (ends[1].y - ends[0].y) / length } : { x: 1, y: 0 };
  // Ticks stand across the sweep, above and below the row of dots.
  const across = { x: -along.y, y: along.x };
  const reach = view ? Math.max(5, Math.min(10, view.box.height / 4)) : 6;
  const tick = (p: Pt, side: number) =>
    `M${p.x + side * across.x * 3} ${p.y + side * across.y * 3}l${side * across.x * reach} ${side * across.y * reach}`;
  const half = (d: PatternDot) => Math.max(0, d.lengthPx / 2);
  const capsule = (d: PatternDot) =>
    `M${d.x - along.x * half(d)} ${d.y - along.y * half(d)}L${d.x + along.x * half(d)} ${d.y + along.y * half(d)}`;
  const state = !view ? "idle" as const : view.verdict === "ok" ? "ok" as const : "fault" as const;
  return { eye, view, tick, capsule, state, room: roomBar(view), mat: stepFrame(props.session, "pattern" + eye) };
}));
/** The sweep's place on x, drawn on ±1.1 × the aim limit. */
function roomBar(view: PatternView | null) {
  const room = view?.room;
  if (!room) return null;
  const k = 100 / (1.1 * room.limitV), at = (v: number) => 100 + k * v;
  const clampV = (v: number) => Math.max(-1.1 * room.limitV, Math.min(1.1 * room.limitV, v));
  const band = ([lo, hi]: [number, number]) => ({ x: at(clampV(lo)), width: Math.max(0, at(clampV(hi)) - at(clampV(lo))) });
  const short = !room.spanV;
  const title = `Sweep on x · aim ${signed(room.aimV, 2)} V · ` +
    (room.spanV ? `swing ${signed(room.spanV[0], 2)}…${signed(room.spanV[1], 2)} V` : "no swing fits") +
    ` · needs ±${room.neededV.toFixed(2)} V · limit ±${room.limitV} V`;
  return { limit: [at(-room.limitV), at(room.limitV)], aim: at(clampV(room.aimV)), frame: band(room.frameV),
    span: room.spanV && band(room.spanV), needed: band(room.neededSpanV), short, title };
}
function sweepTitle(view: PatternView | null) {
  const spread = view?.probeSpreadPct != null ? ` ± ${view.probeSpreadPct.toFixed(2)}%` : "";
  const scale = view?.pxPerV ? ` · probe ${signed(view.pxPerV.x, 1)}, ${signed(view.pxPerV.y, 1)} px/V${spread}` : "";
  const span = view?.sweep ? ` · commanded x ${signed(view.sweep.centerV - view.sweep.amplitudeV, 2)} to ${signed(view.sweep.centerV + view.sweep.amplitudeV, 2)} V` : "";
  return (view?.sweep ? `Smear sweep · ${view.sweep.dots} dots expected` : "Smear sweep") + span + scale;
}
const clockState = computed(() => !props.picture ? "idle" as const : props.picture.clockHz ? "ok" as const : "fault" as const);
function hzTitle(view: PatternView | null | undefined) {
  const gain = view?.sweepGain;
  return [`set ${props.hz} Hz`,
    view?.smearHz ? `dot pitch ${view.smearHz.toFixed(1)} Hz` : null,
    props.picture?.clockHz ? `pulse clock ${props.picture.clockHz.toFixed(2)} Hz` : null,
    gain ? `sweep gain ${gain.model.toFixed(3)} modelled` + (gain.measured ? ` · ${gain.measured.toFixed(3)} measured` : "") : null,
  ].filter(Boolean).join(" · ");
}
/** The frequency that decides the verdict: on an off-comb fail the one
 *  outside tolerance (the dot pitch first), else the one reported. */
function headline(view: PatternView | null | undefined) {
  const off = (hz: number | null | undefined) => hz != null && Math.abs(hz / props.hz - 1) > PATTERN_HZ_TOLERANCE;
  if (view?.verdict === "off-comb" && off(view.smearHz)) return { hz: view.smearHz!, source: "pitch", failed: true };
  const clocked = !!props.picture?.clockHz && view?.measuredHz === props.picture.clockHz;
  return { hz: view?.measuredHz ?? null, source: clocked ? "clk" : "pitch", failed: view?.verdict === "off-comb" };
}
const hzError = (measured: number | null) => measured === null ? null : 100 * (measured / props.hz - 1);
</script>

<template>
  <section class="pattern" aria-label="Pattern">
    <figure v-for="s in strips" :key="s.eye" :class="[s.state, s.view?.verdict]">
      <figcaption>
        <strong :style="{ color: EYE_COLOR[s.eye] }">{{ EYE_NAME[s.eye] }}</strong>
        <span class="readouts">
          <span :class="['hz', { failed: headline(s.view).failed }]" :title="hzTitle(s.view) + ` · pass within ±${100 * PATTERN_HZ_TOLERANCE}%`">
            {{ headline(s.view).hz?.toFixed(1) ?? '—' }} Hz <small class="source">{{ headline(s.view).source }}</small>
            <small>{{ hzError(headline(s.view).hz) === null ? '—' : signed(hzError(headline(s.view).hz)!, 1) }}% of {{ hz }}</small>
          </span>
          <span class="duty" :title="s.view?.dutyAtMost ? `Dots too short to resolve against the still dot · set ${dutyPct}%`
            : `Dot length over pitch · set ${dutyPct}%`">{{ s.view?.dutyAtMost ? '≤ ' : '' }}{{ s.view?.dutyPct?.toFixed(1) ?? '—' }}% duty</span>
          <span class="sweep" :title="sweepTitle(s.view)">
            {{ s.view?.sweep ? s.view.sweep.hz.toFixed(0) + ' Hz · ' + signed(s.view.sweep.centerV, 2) + ' ± ' + s.view.sweep.amplitudeV.toFixed(2) + ' V' : '—' }}</span>
          <span class="count" title="Dots under ticks">{{ s.view?.matched ?? '—' }}/{{ s.view?.expected ?? '—' }}</span>
          <span class="clock" :title="picture?.clockHz ? `Pulse clock ${picture.clockHz.toFixed(2)} Hz` : picture ? 'No pulse clock' : 'Pulse clock'">
            <StateGlyph :state="clockState" :size="12" />{{ picture?.clockHz?.toFixed(1) ?? '—' }} Hz clk
          </span>
        </span>
        <StateGlyph :state="s.state" :title="s.view ? (s.view.verdict === 'ok' ? 'Pattern matches' : reason(s.view)) : undefined" />
      </figcaption>
      <FrameView class="strip" :mat="s.mat" :fullscreen="false" :overlay="false" :theme="EYE_COLOR[s.eye]">
        <g v-if="s.view" class="overlay">
          <rect v-if="s.view.verdict === 'clipped'" class="clip-box" x="0" y="0" :width="s.view.box.width" :height="s.view.box.height" />
          <rect v-for="(p, i) in s.view.ends ?? []" :key="'e' + i" class="end" :x="p.x - 3" :y="p.y - 3" width="6" height="6" />
          <g v-for="(p, i) in s.view.ticks" :key="'t' + i" :class="['tick', { miss: !p.hit }]">
            <path :d="s.tick(p, 1)" /><path :d="s.tick(p, -1)" />
          </g>
          <template v-for="(d, i) in s.view.dots" :key="'d' + i">
            <path :class="['capsule', { off: !d.matched, bad: !!d.rejection }]" :d="s.capsule(d)" />
            <circle v-if="d.rejection === 'edge'" class="clipped-end" :cx="d.x" :cy="d.y" r="7" />
          </template>
        </g>
        <template #empty><span class="empty" /></template>
      </FrameView>
      <svg class="room" viewBox="0 0 200 12" preserveAspectRatio="none" role="img" :aria-label="s.room?.title ?? 'Sweep on x'">
        <title>{{ s.room?.title ?? 'Sweep on x' }}</title>
        <template v-if="s.room">
          <line class="axis" x1="0" y1="6" x2="200" y2="6" />
          <rect class="frame-band" :x="s.room.frame.x" y="3" :width="s.room.frame.width" height="6" />
          <rect :class="['needed', { short: s.room.short }]" :x="s.room.needed.x" y="2" :width="s.room.needed.width" height="8" />
          <rect v-if="s.room.span" class="span" :x="s.room.span.x" y="4" :width="s.room.span.width" height="4"
            :style="{ fill: EYE_COLOR[s.eye] }" />
          <line class="limit" :x1="s.room.limit[0]" y1="0" :x2="s.room.limit[0]" y2="12" />
          <line class="limit" :x1="s.room.limit[1]" y1="0" :x2="s.room.limit[1]" y2="12" />
          <line class="aim" :x1="s.room.aim" y1="0" :x2="s.room.aim" y2="12" />
        </template>
      </svg>
      <p class="reason">{{ reason(s.view) }}</p>
    </figure>
  </section>
</template>

<style scoped>
.hz.failed { color: var(--danger-text); }
.hz .source { color: var(--text-muted); }
.pattern { display: grid; gap: 12px; align-content: start; height: 100%; }
figure { margin: 0; display: grid; gap: 6px; }
figcaption { display: flex; align-items: center; gap: 8px; }
.readouts { margin-left: auto; display: flex; gap: 14px; color: var(--text-strong); font-variant-numeric: tabular-nums; }
.readouts > span { text-align: right; }
.hz { min-width: 27ch; }
.duty { min-width: 11ch; }
.count { min-width: 5ch; }
.sweep { min-width: 22ch; color: var(--text-muted); }
.clock { min-width: 15ch; display: inline-flex; align-items: center; justify-content: flex-end; gap: 4px; color: var(--text-muted); }
small { color: var(--text-muted); font-size: 11px; }
.strip { height: clamp(90px, 16vh, 200px); margin: 0 !important; background: var(--bg-canvas); }
.empty { position: absolute; inset: 0; }
.overlay { pointer-events: none; fill: none; }
.overlay * { vector-effect: non-scaling-stroke; }
.tick path { stroke: var(--accent-bright); stroke-width: 1.5px; }
.tick.miss path { stroke: var(--danger); stroke-width: 2px; }
.capsule { stroke: var(--ok); stroke-width: 7px; stroke-linecap: round; opacity: .55; }
.capsule.off, .capsule.bad { stroke: var(--danger); }
.clipped-end { stroke: var(--danger); stroke-width: 2px; }
.clip-box { stroke: var(--danger); stroke-width: 3px; }
.fault.off-comb .tick path { stroke: var(--warn); }
.end { stroke: var(--text-muted); stroke-width: 1px; }
.reason { margin: 0; min-height: 1.3em; color: var(--danger-text); }
.room { width: 100%; height: 12px; display: block; }
.room * { vector-effect: non-scaling-stroke; }
.room .axis { stroke: var(--border-strong); stroke-width: 1px; }
.room .frame-band { fill: var(--text-muted); opacity: .18; }
.room .needed { fill: none; stroke: var(--text-muted); stroke-width: 1px; stroke-dasharray: 3 2; }
.room .needed.short { stroke: var(--danger); stroke-width: 1.5px; }
.room .span { opacity: .75; }
.room .limit { stroke: var(--danger); stroke-width: 2px; }
.room .aim { stroke: var(--text-strong); stroke-width: 2px; }
</style>
