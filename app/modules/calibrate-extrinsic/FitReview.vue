<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<!--
  The poses of the fit, the worst first, and what the three cameras saw of the one under the pointer.
  spec: docs/spec/application/calibrate-extrinsic.md#fit-review
-->
<script setup lang="ts">
import { computed, ref } from "vue";
import { ROLE, THEME } from "@lib/camera-config";
import { EYES } from "@lib/eyes";
import StateGlyph from "@src/components/StateGlyph.vue";
import UiCameraMark from "@src/ui/UiCameraMark.vue";
import type { Point2d } from "core/Geometry";
import type { ExtrinsicRecord, FinStats } from "./contract";
import { OUTLIER_RMS, reviewRows } from "./fit-review";

const props = defineProps<{ records: readonly ExtrinsicRecord[]; fin: FinStats | null }>();
const tooFew = computed(() => !!props.fin && props.fin.samples < props.fin.minSamples);
const rms = computed(() => ({ L: props.fin?.rmsL ?? null, R: props.fin?.rmsR ?? null }));
const rows = computed(() => reviewRows(props.records.length, props.fin));
const outliers = computed(() => rows.value.filter(({ outlier }) => outlier.L || outlier.R).length);
/** Full length of a bar, volts. */
const top = computed(() => Math.max(1e-9, ...rows.value.flatMap(({ residual }) => EYES.map(eye => residual[eye] ?? 0)),
  ...EYES.map(eye => OUTLIER_RMS * (rms.value[eye] ?? 0))));
const volts = (value: number | null) => value === null ? "—" : value.toFixed(3);

const picked = ref<number | null>(null);
const shown = computed(() => rows.value.find(({ index }) => index === picked.value)?.index ?? rows.value[0]?.index);

/** The corners are sensor pixels: a frame around them, with room. */
function bbox(points: readonly Point2d[]): string {
  if (!points.length) return "0 0 1 1";
  const xs = points.map(p => p.x), ys = points.map(p => p.y);
  const x0 = Math.min(...xs), y0 = Math.min(...ys);
  const w = Math.max(Math.max(...xs) - x0, 1), h = Math.max(Math.max(...ys) - y0, 1), pad = Math.max(w, h) * 0.2;
  return `${x0 - pad} ${y0 - pad} ${w + pad * 2} ${h + pad * 2}`;
}
const outlines = computed(() => (["L", "C", "R"] as const).map(role => {
  const points = (shown.value === undefined ? undefined : props.records[shown.value])?.[role].img_pts ?? [];
  return { role, box: bbox(points), points: points.map(({ x, y }) => `${x},${y}`).join(" ") };
}));
</script>

<template>
  <section class="review monospace">
    <div v-if="fin" class="quality">
      <StateGlyph :state="tooFew ? 'fault' : 'ok'" :title="tooFew ? 'Too few poses for a fit: capture more' : 'Enough poses for a fit'" />
      <strong>{{ fin.samples }}</strong><span title="Least poses for a fit">poses ≥ {{ fin.minSamples }}</span>
      <span v-if="outliers" class="outliers" :title="`Poses beyond ${OUTLIER_RMS} × RMS`"><StateGlyph state="warning" :size="12" :title="`Poses beyond ${OUTLIER_RMS} × RMS`" />{{ outliers }}</span>
    </div>
    <div class="body">
      <div class="poses" role="listbox" aria-label="Poses, the worst first">
        <div class="row head">
          <span title="Pose, in the order of capture">#</span>
          <template v-for="eye in EYES" :key="eye"><span class="of"><UiCameraMark :role="eye" /><span title="Root mean square of the residuals">RMS</span></span>
            <strong :title="`${ROLE[eye]}: residual between the fit and the recorded pose`">{{ volts(rms[eye]) }} V</strong><span /></template>
        </div>
        <div v-for="{ index, residual, outlier } in rows" :key="index" class="row" role="option" tabindex="0" :aria-selected="index === shown"
          @mouseenter="picked = index" @focus="picked = index">
          <span>{{ index + 1 }}</span>
          <template v-for="eye in EYES" :key="eye">
            <span class="bar" :class="{ outlier: outlier[eye] }"><i v-if="residual[eye] !== null" :style="{ inlineSize: `${100 * residual[eye]! / top}%`, color: outlier[eye] ? undefined : THEME[eye] }" />
              <b v-if="rms[eye] !== null" :style="{ insetInlineStart: `${100 * OUTLIER_RMS * rms[eye]! / top}%` }" /></span>
            <span class="value" :class="{ outlier: outlier[eye] }">{{ volts(residual[eye]) }}</span>
            <span><StateGlyph v-if="outlier[eye]" state="warning" :size="12" :title="`Beyond ${OUTLIER_RMS} × RMS`" /></span>
          </template>
        </div>
      </div>
      <div class="frames">
        <figure v-for="{ role, box, points } in outlines" :key="role">
          <figcaption class="text-caption"><UiCameraMark :role="role" /><span>{{ shown === undefined ? "—" : `# ${shown + 1}` }}</span></figcaption>
          <svg :viewBox="box" role="img" :aria-label="`Marker outline, ${ROLE[role]}`">
            <polygon v-if="points" :points="points" fill="none" :stroke="THEME[role]" stroke-width="2" vector-effect="non-scaling-stroke" />
          </svg>
        </figure>
      </div>
    </div>
  </section>
</template>

<style scoped>
.review { flex: 1; min-block-size: 0; display: flex; flex-direction: column; gap: var(--sp-4); font-size: var(--fs-label); font-variant-numeric: tabular-nums; }
.quality { flex: none; display: flex; align-items: center; gap: var(--sp-6); block-size: var(--h-caption); color: var(--text-muted); }
.quality strong { color: var(--text); }
.outliers { display: flex; align-items: center; gap: var(--sp-4); margin-inline-start: var(--sp-6); color: var(--warn); }
/* Three frames one above the other, as wide as a third of the height allows. */
.body { --frame: calc((100cqb - 3 * var(--h-caption) - 2 * var(--sp-4)) / 3); flex: 1; min-block-size: 0; container-type: size; display: flex; gap: var(--sp-12); }
.poses { flex: 1; min-inline-size: 0; overflow-y: auto; scrollbar-width: thin; }
.row { display: grid; grid-template-columns: 3ch repeat(2, minmax(0, 1fr) 8ch var(--sp-12)); column-gap: var(--sp-6); align-items: center;
  block-size: var(--h-table-row); padding-inline-end: var(--sp-6); text-align: end; }
.row > :first-child { color: var(--text-muted); }
.row > * { display: flex; align-items: center; justify-content: end; }
.row[aria-selected="true"] { background: var(--tint-2); }
.row:focus-visible { outline: 1px solid var(--accent-bright); outline-offset: -1px; }
.head { position: sticky; inset-block-start: 0; z-index: 1; block-size: var(--h-caption); background: var(--bg-app); color: var(--text-muted); }
.head strong { color: var(--text); white-space: nowrap; }
.of { gap: var(--sp-6); }
.row > .bar { position: relative; justify-content: start; block-size: 100%; }
.bar i { block-size: 8px; background: currentColor; opacity: .7; }
.bar b { position: absolute; inset-block: 1px; inline-size: 1px; background: var(--border-strong); }
.outlier { color: var(--warn); }
.frames { flex: none; display: grid; gap: var(--sp-4); align-content: start; }
figure { margin: 0; inline-size: calc(var(--frame) * 4 / 3); }
figcaption { display: flex; align-items: center; gap: var(--sp-6); block-size: var(--h-caption); }
svg { box-sizing: border-box; display: block; inline-size: 100%; block-size: var(--frame); background: var(--bg-chrome); border: 1px solid var(--border); }
</style>
