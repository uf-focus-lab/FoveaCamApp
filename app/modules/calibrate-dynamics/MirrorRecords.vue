<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<script setup lang="ts">
import { computed } from "vue";
import type { Bounded } from "core/Motion";
import UiButton from "@src/ui/UiButton.vue";
import type { DynamicsResult, Record2 } from "./contract";
import { LIVE_AXES, LIVE_EYES, type LiveEye } from "./study";

const props = defineProps<{
  stored: Partial<Record<LiveEye, Record2>> | null;
  result: DynamicsResult | null;
  saved: { at: number; state: "saved" | "pending" } | null;
  saving: boolean;
}>();
const emit = defineEmits<{ save: [] }>();

const fields = [
  { key: "resonanceHz", label: "f₀", unit: "Hz", digits: 0 },
  { key: "q", label: "Q", unit: "", digits: 1 },
  { key: "delayUs", label: "τ", unit: "µs", digits: 0 },
  { key: "gainRadPerVolt", label: "g", unit: "mrad/V", digits: 2, scale: 1000 },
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
const saveTitle = computed(() => !props.saved ? "Write to the controller and export the observations"
  : (props.saved.state === "pending" ? "Queued until the drivers are off · " : "Saved ")
    + new Date(props.saved.at).toLocaleTimeString());
const canSave = computed(() => LIVE_EYES.some(eye => props.result?.records[eye]?.refined));
</script>

<template>
  <section v-if="rows.length" class="records" aria-label="Mirror records">
    <table>
      <thead>
        <tr><th /><th /><th /><th v-for="f in fields" :key="f.key" :title="f.unit">{{ f.label }}</th></tr>
      </thead>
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
    <UiButton v-if="canSave" class="save" icon="export" :pending="saving"
      :title="saveTitle" @click="emit('save')">{{ !saved ? 'Save records' : saved.state === 'pending' ? 'Queued' : 'Saved' }}</UiButton>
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
.save { min-width: 9em; }
</style>
