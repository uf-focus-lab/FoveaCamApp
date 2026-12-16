<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed } from "vue";
import type { PlannedVisit } from "./planner/loop";

const props = defineProps<{
  visits: PlannedVisit[];
  origin: number;
  duration: number;
  pass: number;
  time?: number;
  selected: string;
  color: (id: string) => string;
}>();
defineEmits<{ select: [id: string] }>();
const eyes = [{ eye: "L", side: "left" }, { eye: "R", side: "right" }] as const;
const pct = (t: number) => (100 * t / props.duration) + "%";
const ms = (us: number) => Number((us / 1000).toFixed(3));
const chart = computed(() => {
  let peak = 1;
  for (const v of props.visits) {
    for (const { left, right } of v.motion.samples)
      peak = Math.max(peak, Math.abs(left.x), Math.abs(left.y), Math.abs(right.x), Math.abs(right.y));
  }
  return eyes.map(({ eye, side }) => {
    const shots = props.visits.flatMap(({ schedule: s, target }) => s.markers
      .filter(m => m.cameras.includes(eye)).map(m => ({
        id: target.id, at: s.startUs - props.origin + m.tOffsetUs, pulse: m.pulseUs,
      })));
    const traces = (["x", "y"] as const).map(axis => ({
      axis, points: props.visits.flatMap(v => v.motion.samples.map(s =>
        (s.tOffsetUs + v.schedule.startUs - props.origin) + "," + (20 - 17 * s[side][axis] / peak))).join(" "),
    }));
    return { eye, traces, shots };
  });
});
</script>

<template>
  <div class="timeline">
    <header>
      <strong>Pass {{ pass }}</strong>
      <span class="duration">{{ ms(duration) }} ms</span>
      <span class="key"><i class="transit" />Travel</span>
      <span class="key"><i class="wait" />Wait</span>
      <span class="key"><i class="exposure" />Exposure</span>
      <span class="x">X</span><span class="y">Y</span>
    </header>
    <div class="plot">
      <button v-for="{ schedule: s, target } in visits" :key="target.id" type="button"
        class="slot" :aria-pressed="target.id === selected" :aria-label="'Select ' + target.label"
        :style="{ left: pct(s.startUs - origin), width: pct(s.endUs - s.startUs), color: color(target.id) }"
        :title="target.label + ' · ' + ms(s.endUs - s.startUs) + ' ms · Phase wait ' + ms(s.phaseWaitUs)
          + ' ms · Camera wait ' + ms(s.cameraWaitUs) + ' ms'"
        @click="$emit('select', target.id)">
        <span>{{ target.id }}</span>
        <i class="transit" :style="{ left: 0, width: (100 * s.entryUs / (s.endUs - s.startUs)) + '%' }" />
        <i class="transit" :style="{ right: 0, width: (100 * s.exitUs / (s.endUs - s.startUs)) + '%' }" />
      </button>
      <div v-for="lane in chart" :key="lane.eye" class="lane">
        <b>{{ lane.eye }}</b>
        <svg :viewBox="'0 0 ' + duration + ' 40'" preserveAspectRatio="none">
          <polyline v-for="t in lane.traces" :key="t.axis" :class="t.axis" :points="t.points"
            stroke="currentColor" vector-effect="non-scaling-stroke" stroke-width="1.25" fill="none" />
        </svg>
        <i v-for="shot in lane.shots" :key="shot.at" class="shot"
          :style="{ left: pct(shot.at), width: pct(shot.pulse), background: color(shot.id) }"
          :title="shot.id + ' · ' + ms(shot.at) + ' ms · ' + shot.pulse + ' µs'"
          @click="$emit('select', shot.id)" />
      </div>
      <i v-if="time !== undefined" class="head" :style="{ left: pct(time - origin) }" />
      <div class="ticks"><span v-for="i in 6" :key="i" :style="{ left: ((i - 1) * 20) + '%' }">
        {{ ms((i - 1) * duration / 5) }}
      </span></div>
    </div>
  </div>
</template>

<style scoped>
.timeline { padding: 10px 15px 13px; border-top: 1px solid var(--border); }
header, .key, .ticks { display: flex; align-items: center; }
header { gap: 12px; padding-bottom: 10px; flex-wrap: wrap; }
.key { gap: 6px; color: var(--text-muted); font-size: 11px; }
.key i { width: 14px; height: 8px; border-radius: 2px; }
.duration { margin-right: auto; color: var(--text-muted); }
.transit { background: #c4ced338; }
.exposure { background: linear-gradient(90deg, #54dcca, #ffbf59, #b8a2ff); }
.plot, .wait { background: repeating-linear-gradient(125deg, #33383d, #33383d 1px, #15181b 1px, #15181b 5px); }
.plot { position: relative; margin: 0 0 22px 22px; padding-top: 20px; }
.slot { position: absolute; top: 0; height: 100%; background: #12161b; padding: 0; cursor: pointer; border: 0;
  border-top: 2px solid currentColor; font: inherit; overflow: hidden; }
.slot[aria-pressed=true], .slot:hover { background: color-mix(in srgb, currentColor 10%, #12161b); }
.slot span { position: absolute; top: 0; inset-inline: 0; text-align: center; font-weight: 600; }
.slot i { position: absolute; top: 18px; bottom: 0; }
.lane { position: relative; height: 48px; pointer-events: none; border-top: 1px solid #fff2; }
.lane b { position: absolute; left: -20px; top: 13px; }
.lane svg { width: 100%; height: 40px; display: block; }
.x { color: #68beff; }
.y { color: #f5ad55; }
.shot { position: absolute; bottom: 2px; height: 6px; min-width: 1px; border-radius: 1px; pointer-events: all; cursor: pointer; }
.head { position: absolute; inset-block: 0; width: 1px; background: white; box-shadow: 0 0 3px #000; pointer-events: none; }
.head::before { content: ""; position: absolute; left: -4px; border: 5px solid transparent; border-top-color: white; }
.ticks { position: absolute; inset: 100% 0 auto; height: 22px; color: var(--text-muted);
  font: 10px/22px var(--ui-mono); }
.ticks span { position: absolute; }
.ticks span:not(:first-child, :last-child) { transform: translateX(-50%); }
.ticks span:last-child { transform: translateX(-100%); }
</style>
