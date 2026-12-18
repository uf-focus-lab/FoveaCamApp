<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed } from "vue";
import type { Bounded } from "core/Motion";
import UiButton from "@src/ui/UiButton.vue";
import StateGlyph from "@src/components/StateGlyph.vue";
import PendingWrites from "@src/components/PendingWrites.vue";
import { usePendingWrites } from "@src/components/controller-session";
import type { DynamicsResult, Record2 } from "./contract";
import { LIVE_AXES, LIVE_EYES, type LiveEye } from "./study";

const props = defineProps<{
  stored: Partial<Record<LiveEye, Record2>> | null;
  result: DynamicsResult | null;
  saved: { at: number; state: "saved" | "pending" } | null;
  saving: boolean;
  error: string;
}>();
const emit = defineEmits<{ save: [] }>();

const fields = [
  { key: "resonanceHz", label: "f₀", unit: "Hz", digits: 0, title: "Resonance (Hz)" },
  { key: "q", label: "Q", unit: "", digits: 1, title: "Quality factor" },
  { key: "delayUs", label: "τ", unit: "µs", digits: 0, title: "Delay (µs)" },
  { key: "gainRadPerVolt", label: "g", unit: "mrad/V", digits: 2, scale: 1000, title: "Gain (mrad/V)" },
] as const;

const interval = (b: Bounded, scale = 1) => typeof b === "number" ? { value: b * scale, min: b * scale, max: b * scale }
  : { value: b.value * scale, min: (b.min ?? b.value) * scale, max: (b.max ?? b.value) * scale };

const rows = computed(() => LIVE_EYES.flatMap(eye => {
  const records = props.result?.records[eye];
  const stored = records?.stored ?? props.stored?.[eye] ?? null;
  const columns = [
    { kind: "Controller", record: stored },
    ...(records ? [{ kind: "Measured", record: records.measured }, { kind: "Saved as", record: records.refined }] : []),
  ];
  if (!columns.some(c => c.record)) return [];
  return [{ eye, provisional: !!records?.provisional, columns: columns.map(({ kind, record }) => ({ kind,
    axes: LIVE_AXES.map(axis => ({ axis, cells: fields.map(f => {
      if (!record) return null;
      const i = interval(record[axis][f.key] as Bounded, "scale" in f ? f.scale : 1);
      return { text: i.value.toFixed(f.digits), title: f.label + " " + i.min.toFixed(f.digits) + " – " + i.max.toFixed(f.digits) + " " + f.unit,
        wide: i.max - i.min > 0.2 * Math.abs(i.value) };
    }) })) })) }];
}));
const saveTitle = computed(() => !props.saved ? "Write the records to the controller"
  : "Saved " + new Date(props.saved.at).toLocaleTimeString());
const canSave = computed(() => LIVE_EYES.some(eye => props.result?.records[eye]?.refined));
const pending = usePendingWrites();
</script>

<template>
  <section class="records" aria-label="Mirror records">
    <table>
      <thead>
        <tr><th /><th /><th /><th v-for="f in fields" :key="f.key" :title="f.title">{{ f.label }}</th></tr>
      </thead>
      <tbody v-if="!rows.length">
        <tr v-for="(axis, i) in LIVE_AXES" :key="axis" :class="{ first: i === 0 }">
          <th>{{ i === 0 ? '—' : '' }}</th><th /><th class="axis">{{ axis.toUpperCase() }}</th>
          <td v-for="f in fields" :key="f.key">—</td>
        </tr>
      </tbody>
      <tbody v-for="row in rows" :key="row.eye">
        <template v-for="column in row.columns" :key="column.kind">
          <tr v-for="(a, i) in column.axes" :key="a.axis" :class="{ first: i === 0 }">
            <th v-if="i === 0" :rowspan="2" :class="row.eye === 'L' ? 'left' : 'right'">{{ row.eye }}</th>
            <th v-if="i === 0" :rowspan="2" class="kind">{{ column.kind }}</th>
            <th class="axis">{{ a.axis.toUpperCase() }}</th>
            <td v-for="(cell, k) in a.cells" :key="k" :title="cell?.title" :class="{ wide: cell?.wide }">{{ cell?.text ?? '—' }}</td>
          </tr>
        </template>
      </tbody>
    </table>
    <span class="save-row" :class="{ hidden: !canSave }">
      <UiButton class="save" icon="export" :pending="saving" :disabled="!canSave"
        :title="saveTitle" @click="emit('save')">{{ saved ? 'Saved' : 'Save records' }}</UiButton>
      <StateGlyph :class="{ hidden: !error }" state="fault" :title="error || undefined" />
      <PendingWrites :count="pending" />
    </span>
  </section>
</template>

<style scoped>
.records { display: flex; gap: 12px; align-items: flex-start; font: 11px var(--font-mono); font-variant-numeric: tabular-nums; }
table { border-collapse: collapse; }
th, td { padding: 1px 6px; text-align: right; white-space: nowrap; }
thead th, .kind, .axis { color: var(--text-muted); font-weight: normal; }
tr.first > * { border-top: 1px solid var(--border); }
.left { color: var(--role-l); }
.right { color: var(--role-r); }
.kind { text-align: left; }
.wide { color: var(--warn); }
.save-row { display: inline-flex; align-items: center; gap: 6px; }
.save { min-width: 9em; }
.hidden { visibility: hidden; }
</style>
