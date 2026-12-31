<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { ROLE } from "@lib/camera-config";
import { computed } from "vue";
import FrameView from "@src/components/FrameView.vue";
import StateGlyph from "@src/components/StateGlyph.vue";
import { PATTERN_HZ_TOLERANCE, type PatternDot, type PatternPicture, type PatternView, type Pt } from "./procedure";
import type { Status } from "@src/ui/status";
import { patternReadouts, patternReason, type ReadoutMark } from "./pattern-readouts";
import { EYE_COLOR, signed, stepFrame, type DynamicsSession } from "./step-frame";
import type { LiveEye } from "./study";

const props = defineProps<{ session: DynamicsSession; picture: PatternPicture | null; eyes: readonly LiveEye[];
  hz: number; dutyPct: number }>();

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
  // A held probe end: a bracket opening toward the sweep, in its own band past the ticks' ends, so a dot's tick
  // beside a probe end never runs into it.
  const bracket = (p: Pt, end: number) => {
    const inward = end === 0 ? 1 : -1, serif = 3, start = 3 + reach + 3;
    const arm = (side: number) => {
      const from = { x: p.x + side * across.x * start, y: p.y + side * across.y * start };
      const to = { x: p.x + side * across.x * (start + reach * 0.7), y: p.y + side * across.y * (start + reach * 0.7) };
      return `M${from.x} ${from.y}L${to.x} ${to.y}l${inward * along.x * serif} ${inward * along.y * serif}`;
    };
    return arm(1) + arm(-1);
  };
  const half = (d: PatternDot) => Math.max(0, d.lengthPx / 2);
  const capsule = (d: PatternDot) =>
    `M${d.x - along.x * half(d)} ${d.y - along.y * half(d)}L${d.x + along.x * half(d)} ${d.y + along.y * half(d)}`;
  const state = !view ? "idle" as const : view.verdict === "ok" ? "ok" as const : "fault" as const;
  return { eye, view, tick, bracket, capsule, state, readouts: readouts(view), room: roomBar(view), mat: stepFrame(props.session, "pattern" + eye) };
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
const readouts = (view: PatternView | null | undefined) => patternReadouts(view, props.hz, props.dutyPct, props.picture?.clockHz);
const glyph = (mark: ReadoutMark): Status | null => mark === "ok" || mark === "fault" ? mark : null;
</script>

<template>
  <section class="pattern" aria-label="Pattern">
    <figure v-for="s in strips" :key="s.eye" :class="[s.state, s.view?.verdict]">
      <figcaption>
        <span class="text-caption">{{ ROLE[s.eye] }}</span>
        <StateGlyph :state="s.state" :title="s.view ? (s.view.verdict === 'ok' ? 'Pattern matches' : patternReason(s.view)) : undefined" />
        <span class="readouts">
          <span :class="['hz', 'checked', { failed: s.readouts.clock.failed }]"
            :title="`Pulse clock ${s.readouts.clock.hz?.toFixed(2) ?? '—'} Hz against the set ${hz} Hz · pass within ±${100 * PATTERN_HZ_TOLERANCE}% · ` + hzTitle(s.view)">
            ◔ Δ {{ s.readouts.clock.text }}<span class="mark"><StateGlyph v-if="glyph(s.readouts.clock.mark)" :state="glyph(s.readouts.clock.mark)!" :size="11" /><template
              v-else-if="s.readouts.clock.mark === 'unknown'">?</template></span></span>
          <span :class="['hz', 'checked', { failed: s.readouts.pitch.failed }]" :title="s.readouts.pitch.title">
            ⋯ Δ {{ s.readouts.pitch.text }}<span class="mark"><StateGlyph v-if="glyph(s.readouts.pitch.mark)" :state="glyph(s.readouts.pitch.mark)!" :size="11" /><template
              v-else-if="s.readouts.pitch.mark === 'unknown'">?</template></span></span>
          <span :class="['duty', 'checked', { muted: s.readouts.duty.muted, failed: s.readouts.duty.failed }]" :title="s.readouts.duty.title">
            {{ s.readouts.duty.text }}<span class="mark"><StateGlyph v-if="glyph(s.readouts.duty.mark)" :state="glyph(s.readouts.duty.mark)!" :size="11" /><template
              v-else-if="s.readouts.duty.mark === 'unknown'">?</template></span></span>
          <span class="sweep" :title="sweepTitle(s.view)">
            {{ s.view?.sweep ? s.view.sweep.hz.toFixed(0) + ' Hz · ' + signed(s.view.sweep.centerV, 2) + ' ± ' + s.view.sweep.amplitudeV.toFixed(2) + ' V' : '—' }}</span>
          <span class="count" title="Dots under ticks">{{ s.view?.matched ?? '—' }}/{{ s.view?.expected ?? '—' }}</span>
          <span :class="['clock', { failed: !!picture && !picture.clockHz }]"
            :title="picture?.clockHz ? `Pulse clock ${picture.clockHz.toFixed(2)} Hz` : picture ? 'No pulse clock' + (picture.clockIssue ? ' · ' + picture.clockIssue : '') : 'Pulse clock'">
            ◔ {{ picture?.clockHz ? picture.clockHz.toFixed(1) + ' Hz' : picture ? 'none' : '—' }}
          </span>
        </span>
      </figcaption>
      <FrameView class="strip" :mat="s.mat" :fullscreen="false" :info="false" :theme="EYE_COLOR[s.eye]">
        <g v-if="s.view" class="overlay">
          <rect v-if="s.view.verdict === 'clipped'" class="clip-box" x="0" y="0" :width="s.view.box.width" :height="s.view.box.height" />
          <path v-for="(p, i) in s.view.ends ?? []" :key="'e' + i" class="end" :d="s.bracket(p, i)">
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
          <rect :class="['needed', { short: s.room.short }]" :x="s.room.needed.x" y="2" :width="s.room.needed.width" height="8"><title>{{ s.room.titles.needed }} · {{ s.room.titles.frame }}</title></rect>
          <rect v-if="s.room.span" class="span" :x="s.room.span.x" y="4" :width="s.room.span.width" height="4"><title>{{ s.room.titles.span }}</title></rect>
          <line class="limit" :x1="s.room.limit[0]" y1="0" :x2="s.room.limit[0]" y2="12"><title>{{ s.room.titles.limit }}</title></line>
          <line class="limit" :x1="s.room.limit[1]" y1="0" :x2="s.room.limit[1]" y2="12"><title>{{ s.room.titles.limit }}</title></line>
          <line class="aim" :x1="s.room.aim" y1="0" :x2="s.room.aim" y2="12"><title>{{ s.room.titles.aim }}</title></line>
        </template>
      </svg>
      <p class="reason">{{ patternReason(s.view) }}</p>
    </figure>
  </section>
</template>

<style scoped>
.hz.failed, .duty.failed, .clock.failed { color: var(--danger-text); }

.duty.muted { color: var(--text-muted); }
.mark { display: inline-grid; place-items: center; inline-size: 11px; color: var(--text-muted); }
.checked { display: inline-flex; align-items: center; justify-content: flex-end; gap: var(--sp-4); }
.hidden { visibility: hidden; }
/* The strips share the height: the comb is the evidence. */
.pattern { display: grid; grid-auto-rows: minmax(0, 1fr); gap: var(--sp-12); height: 100%; }
figure { margin: 0; display: grid; grid-template-rows: auto minmax(0, 1fr) auto auto; gap: var(--sp-6); min-height: 0; }
figcaption { display: flex; align-items: center; gap: var(--sp-6); block-size: var(--h-caption); min-width: 0; white-space: nowrap; }
.readouts { margin-left: auto; display: flex; gap: var(--sp-12); min-width: 0; overflow: hidden; color: var(--text-strong); font-variant-numeric: tabular-nums; }
.readouts > span { text-align: right; white-space: nowrap; }
.hz { min-width: 12ch; }
.duty { min-width: 14ch; }
.count { min-width: 5ch; }
.sweep { min-width: 22ch; color: var(--text-muted); }
.clock { min-width: 11ch; color: var(--text-muted); }
small { color: var(--text-muted); font-size: var(--fs-label); }
.strip { height: 100% !important; min-height: 0; margin: 0 !important; background: var(--bg-canvas); }
.empty { position: absolute; inset: 0; }
.overlay { pointer-events: none; fill: none; }
.overlay * { vector-effect: non-scaling-stroke; }
.tick path { stroke: var(--text); stroke-width: 1.5px; }
.tick.miss path { stroke: var(--danger); stroke-width: 2px; }
.capsule { stroke: var(--ok); stroke-width: 7px; stroke-linecap: round; opacity: .55; }
.capsule.off, .capsule.bad { stroke: var(--danger); }
.clipped-end { stroke: var(--danger); stroke-width: 2px; }
.clip-box { stroke: var(--danger); stroke-width: 3px; }
.fault.off-comb .tick path { stroke: var(--danger); stroke-dasharray: 2 2; }
.end { stroke: var(--text-faint); stroke-width: 1px; }
.reason { margin: 0; min-height: var(--h-table-row); color: var(--danger-text); }
.room { width: 100%; height: 12px; display: block; }
.room * { vector-effect: non-scaling-stroke; }
.room .axis { stroke: var(--border-strong); stroke-width: 1px; }
.room .needed { fill: none; stroke: var(--text-muted); stroke-width: 1px; stroke-dasharray: 3 2; }
.room .needed.short { stroke: var(--danger); stroke-width: 1.5px; }
.room .span { fill: var(--text-strong); opacity: .6; }
.room .limit { stroke: var(--text); stroke-width: 2px; }
.room .aim { stroke: var(--text); stroke-width: 2px; }
</style>
