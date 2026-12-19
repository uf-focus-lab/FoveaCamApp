<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed } from "vue";
import FrameView from "@src/components/FrameView.vue";
import StateGlyph from "@src/components/StateGlyph.vue";
import { DETECT_LEVEL, PATTERN_DUTY_TOLERANCE_PP, PATTERN_HZ_TOLERANCE, type PatternDot, type PatternPicture, type PatternVerdict, type PatternView, type Pt } from "./procedure";
import { EYE_COLOR, EYE_NAME, signed, stepFrame, type DynamicsSession } from "./step-frame";
import type { LiveEye } from "./study";

const props = defineProps<{ session: DynamicsSession; picture: PatternPicture | null; eyes: readonly LiveEye[];
  hz: number; dutyPct: number }>();

const verdicts: Record<PatternVerdict, string> = {
  ok: "", clipped: "Clipped", saturated: "Saturated", continuous: "Not flashing", "off-comb": "Off comb",
  "long-dots": "Long dots", missing: "Missing dots", clock: "No pulse clock", still: "Mirror did not move",
  unresolvable: "Dots cannot be parted", "too-bright": "LED too bright for slow rings", "too-dim": "LED too dim for the pulse clock",
  "no-pitch": "Dot pitch not measured",
};
function reason(view: PatternView | null) {
  if (!view || view.verdict === "ok") return "";
  const text = verdicts[view.verdict];
  if (view.verdict === "no-pitch" && view.swingCheck?.reason) return text + " · " + view.swingCheck.reason;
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
  const v2 = (v: number) => signed(v, 2);
  return { limit: [at(-room.limitV), at(room.limitV)], aim: at(clampV(room.aimV)), frame: band(room.frameV),
    span: room.spanV && band(room.spanV), needed: band(room.neededSpanV), short, title,
    titles: { limit: `Aim limit ±${room.limitV} V`, aim: `Aim ${v2(room.aimV)} V`,
      frame: `In frame: ${v2(room.frameV[0])}…${v2(room.frameV[1])} V`,
      needed: `Swing the dots need: ${v2(room.neededSpanV[0])}…${v2(room.neededSpanV[1])} V` + (short ? " · does not fit" : ""),
      span: room.spanV ? `Sweep: ${v2((room.spanV[0] + room.spanV[1]) / 2)} ± ${((room.spanV[1] - room.spanV[0]) / 2).toFixed(2)} V` : "" } };
}
function sweepTitle(view: PatternView | null) {
  const spread = view?.probeSpreadPct != null ? ` ± ${view.probeSpreadPct.toFixed(2)}%` : "";
  const scale = view?.pxPerV ? ` · probe ${signed(view.pxPerV.x, 1)}, ${signed(view.pxPerV.y, 1)} px/V${spread}` : "";
  const span = view?.sweep ? ` · commanded x ${signed(view.sweep.centerV - view.sweep.amplitudeV, 2)} to ${signed(view.sweep.centerV + view.sweep.amplitudeV, 2)} V` : "";
  const c = view?.swingCheck;
  const swing = !c ? "" : c.amplitudePx === null ? ` · no swing: ${c.reason ?? "not read"}, pitch not measured`
    : ` · swing ${c.amplitudePx.toFixed(1)} px over ${c.periods.toFixed(2)} periods` + (c.peakPct != null ? `, peak ${c.peakPct.toFixed(0)}%` : "")
      + (c.method === "pulses" ? ", from the pulse places" : c.method === "spread" ? ", from the light's spread" + (c.gridResidual != null ? ` (pulses off the grid, misfit ${c.gridResidual.toFixed(2)})` : "") : "")
      + (c.dotsRatio ? ` · dots/swing ${c.dotsRatio.toFixed(3)}` : "");
  return (view?.sweep ? `Smear sweep · ${view.sweep.dots} dots expected` : "Smear sweep") + span + scale + swing;
}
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
  if (view?.verdict === "no-pitch") return { hz: null, source: "pitch" as const, failed: true };
  if (view?.verdict === "off-comb" && off(view.smearHz)) return { hz: view.smearHz!, source: "pitch" as const, failed: true };
  if (view?.measuredHz != null) return { hz: view.measuredHz, source: "clock" as const, failed: view.verdict === "off-comb" };
  return { hz: view?.smearHz ?? null, source: "pitch" as const, failed: view?.verdict === "off-comb" };
}
const hzError = (measured: number | null) => measured === null ? null : 100 * (measured / props.hz - 1);
const SOURCE = { clock: { glyph: "◔", title: "From the pulse clock" }, pitch: { glyph: "⋯", title: "From the dot pitch" } };
/** Duty as the operator checks it: a measured duty as measured; a bound
 *  as a bound, checked when it already rules out long dots. The tooltip
 *  states the pulse brightness against the camera's range. */
const sig = (v: number) => String(Number(v.toPrecision(2)));
function duty(view: PatternView | null | undefined) {
  const w = view?.dutyWindow, set = props.dutyPct;
  const range = w ? ` · this LED's pulses: slowest ring's turning point ${sig(set / w.max)}× full scale at the least gain,` +
    ` one pulse ${sig(DETECT_LEVEL * set / w.min * 100)}% of full scale at the highest; at the set duty that supports ${sig(w.min)}–${sig(w.max)}%` : "";
  if (view?.verdict === "too-bright" || view?.verdict === "too-dim")
    return { text: set.toFixed(2) + "%", check: false, muted: false, failed: true, title: `Set ${set}%` + range };
  if (!view || view.dutyPct === null) return { text: "—", check: false, muted: true, failed: false, title: "Dot length over pitch" + range };
  if (!view.dutyAtMost) return { text: view.dutyPct.toFixed(2) + "%", check: false, muted: false, failed: view.verdict === "long-dots",
    title: `Dot length over pitch · set ${set}% · passes within +${PATTERN_DUTY_TOLERANCE_PP} points` + range };
  const decisive = view.dutyPct <= set + PATTERN_DUTY_TOLERANCE_PP;
  const title = `Dots too short to measure against the still dot: duty ≤ ${view.dutyPct.toFixed(1)}% · set ${set}%` +
    (decisive ? " · rules out long dots" : "") + range;
  return { text: "≤ " + view.dutyPct.toFixed(1) + "%", check: decisive, muted: true, failed: false, title };
}
</script>

<template>
  <section class="pattern" aria-label="Pattern">
    <figure v-for="s in strips" :key="s.eye" :class="[s.state, s.view?.verdict]">
      <figcaption>
        <strong :style="{ color: EYE_COLOR[s.eye] }">{{ EYE_NAME[s.eye] }}</strong>
        <StateGlyph :state="s.state" :title="s.view ? (s.view.verdict === 'ok' ? 'Pattern matches' : reason(s.view)) : undefined" />
        <span class="readouts">
          <span :class="['hz', { failed: headline(s.view).failed }]"
            :title="`${headline(s.view).hz?.toFixed(2) ?? '—'} Hz against the set ${hz} Hz · pass within ±${100 * PATTERN_HZ_TOLERANCE}% · ` + hzTitle(s.view)">
            <span class="source" :title="SOURCE[headline(s.view).source].title">{{ SOURCE[headline(s.view).source].glyph }}</span>
            Δ {{ hzError(headline(s.view).hz) === null ? '—' : signed(hzError(headline(s.view).hz)!, 1) }}%
          </span>
          <span :class="['duty', { muted: duty(s.view).muted, failed: duty(s.view).failed }]" :title="duty(s.view).title">
            {{ duty(s.view).text }}<StateGlyph :class="{ hidden: !duty(s.view).check }" state="ok" :size="11" /></span>
          <span class="sweep" :title="sweepTitle(s.view)">
            {{ s.view?.sweep ? s.view.sweep.hz.toFixed(0) + ' Hz · ' + signed(s.view.sweep.centerV, 2) + ' ± ' + s.view.sweep.amplitudeV.toFixed(2) + ' V' : '—' }}</span>
          <span class="count" title="Dots under ticks">{{ s.view?.matched ?? '—' }}/{{ s.view?.expected ?? '—' }}</span>
          <span :class="['clock', { failed: !!picture && !picture.clockHz }]"
            :title="picture?.clockHz ? `Pulse clock ${picture.clockHz.toFixed(2)} Hz` : picture ? 'No pulse clock' + (picture.clockIssue ? ' · ' + picture.clockIssue : '') : 'Pulse clock'">
            ◔ {{ picture?.clockHz?.toFixed(1) ?? (picture ? 'none' : '—') }}
          </span>
        </span>
      </figcaption>
      <FrameView class="strip" :mat="s.mat" :fullscreen="false" :overlay="false" :theme="EYE_COLOR[s.eye]">
        <g v-if="s.view" class="overlay">
          <rect v-if="s.view.verdict === 'clipped'" class="clip-box" x="0" y="0" :width="s.view.box.width" :height="s.view.box.height" />
          <path v-for="(p, i) in s.view.ends ?? []" :key="'e' + i" class="end" :d="`M${p.x - 5} ${p.y}h10M${p.x} ${p.y - 5}v10`">
            <title>Held probe spot</title></path>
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
          <rect class="frame-band" :x="s.room.frame.x" y="3" :width="s.room.frame.width" height="6"><title>{{ s.room.titles.frame }}</title></rect>
          <rect :class="['needed', { short: s.room.short }]" :x="s.room.needed.x" y="2" :width="s.room.needed.width" height="8"><title>{{ s.room.titles.needed }}</title></rect>
          <rect v-if="s.room.span" class="span" :x="s.room.span.x" y="4" :width="s.room.span.width" height="4"><title>{{ s.room.titles.span }}</title></rect>
          <line class="limit" :x1="s.room.limit[0]" y1="0" :x2="s.room.limit[0]" y2="12"><title>{{ s.room.titles.limit }}</title></line>
          <line class="limit" :x1="s.room.limit[1]" y1="0" :x2="s.room.limit[1]" y2="12"><title>{{ s.room.titles.limit }}</title></line>
          <line class="aim" :x1="s.room.aim" y1="0" :x2="s.room.aim" y2="12"><title>{{ s.room.titles.aim }}</title></line>
        </template>
      </svg>
      <p class="reason">{{ reason(s.view) }}</p>
    </figure>
  </section>
</template>

<style scoped>
.hz.failed, .duty.failed, .clock.failed { color: var(--danger-text); }
.hz .source { color: var(--text-muted); margin-right: 2px; }
.duty.muted { color: var(--text-muted); }
.duty { display: inline-flex; align-items: center; justify-content: flex-end; gap: 3px; }
.hidden { visibility: hidden; }
.pattern { display: grid; gap: 12px; align-content: start; height: 100%; }
figure { margin: 0; display: grid; gap: 6px; }
figcaption { display: flex; align-items: center; gap: 6px; min-width: 0; }
.readouts { margin-left: auto; display: flex; gap: 14px; min-width: 0; overflow: hidden; color: var(--text-strong); font-variant-numeric: tabular-nums; }
.readouts > span { text-align: right; white-space: nowrap; }
.hz { min-width: 10ch; }
.duty { min-width: 9ch; }
.count { min-width: 5ch; }
.sweep { min-width: 22ch; color: var(--text-muted); }
.clock { min-width: 8ch; color: var(--text-muted); }
small { color: var(--text-muted); font-size: 11px; }
.strip { height: clamp(90px, 16vh, 200px); margin: 0 !important; background: var(--bg-canvas); }
.empty { position: absolute; inset: 0; }
.overlay { pointer-events: none; fill: none; }
.overlay * { vector-effect: non-scaling-stroke; }
.tick path { stroke: var(--text-bright); stroke-width: 1.5px; }
.tick.miss path { stroke: var(--danger); stroke-width: 2px; }
.capsule { stroke: var(--accent); stroke-width: 7px; stroke-linecap: round; opacity: .55; }
.capsule.off, .capsule.bad { stroke: var(--danger); }
.clipped-end { stroke: var(--danger); stroke-width: 2px; }
.clip-box { stroke: var(--danger); stroke-width: 3px; }
.fault.off-comb .tick path { stroke: var(--danger); stroke-dasharray: 2 2; }
.end { stroke: var(--text-bright); stroke-width: 1px; }
.reason { margin: 0; min-height: 1.3em; color: var(--danger-text); }
.room { width: 100%; height: 12px; display: block; }
.room * { vector-effect: non-scaling-stroke; }
.room .axis { stroke: var(--border-strong); stroke-width: 1px; }
.room .frame-band { fill: none; stroke: var(--text-muted); stroke-width: 1px; stroke-dasharray: 2 2; }
.room .needed { fill: none; stroke: var(--text-muted); stroke-width: 1px; stroke-dasharray: 3 2; }
.room .needed.short { stroke: var(--danger); stroke-width: 1.5px; }
.room .span { fill: var(--text-strong); opacity: .6; }
.room .limit { stroke: var(--text-bright); stroke-width: 2px; }
.room .aim { stroke: var(--accent-bright); stroke-width: 2px; }
</style>
