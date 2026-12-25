<!-- One line per producer. The order holds still while numbers move: by name, or as it was when a heading was clicked.
     spec: docs/spec/orchestration/profiler-graph.md#workloads -->
<script setup lang="ts">
import { computed, ref } from "vue";
import { ageTitle, copiesTitle, dispatchTitle, inOrder, sortedNames, stateOf, streamsTitle, WORKLOAD_COLUMNS, type WorkloadColumn, type WorkloadRow } from "./workload-view";

const props = defineProps<{ rows: WorkloadRow[] }>();

const sort = ref<{ by: WorkloadColumn; down: boolean }>({ by: "name", down: false });
const order = ref<string[]>([]);
function sortBy(by: WorkloadColumn) {
  sort.value = { by, down: sort.value.by === by ? !sort.value.down : by !== "name" };
  order.value = sortedNames(props.rows, sort.value.by, sort.value.down);
}
const shown = computed(() => inOrder(props.rows, order.value));

const num = (v: number | null | undefined, digits = 1): string => (v == null || !Number.isFinite(v) ? "—" : v.toFixed(digits));
const percent = (share: number): string => `${(share * 100).toFixed(1)}`;
const rate = (row: WorkloadRow, side: "inputs" | "outputs") => row[side].length ? num(Math.max(...row[side].map(s => s.ratePerSec))) : "—";
</script>

<template>
  <table class="workloads">
    <thead>
      <tr>
        <th v-for="c in WORKLOAD_COLUMNS" :key="c.id" :class="c.id" :title="c.title" :aria-sort="sort.by === c.id ? (sort.down ? 'descending' : 'ascending') : undefined">
          <button type="button" @click="sortBy(c.id)">{{ c.label }}<span class="arrow" aria-hidden="true">{{ sort.by === c.id ? (sort.down ? "▾" : "▴") : "" }}</span></button>
        </th>
      </tr>
    </thead>
    <tbody>
      <tr v-for="w in shown" :key="w.name" :class="stateOf(w)">
        <td class="name" :title="`${w.name}\nThread ${w.name}`"><bdi>{{ w.name }}</bdi></td>
        <td class="state">{{ stateOf(w) }}</td>
        <td class="in" :title="streamsTitle(w.inputs)">{{ w.parked ? "—" : rate(w, "inputs") }}</td>
        <td class="out" :title="streamsTitle(w.outputs)">{{ w.parked ? "—" : rate(w, "outputs") }}</td>
        <td class="gap" :class="{ stall: w.stalled }" :title="streamsTitle([...w.inputs, ...w.outputs])">{{ w.parked ? "—" : num(w.maxIntervalMs) }}</td>
        <td class="load"><span class="track" aria-hidden="true"><i class="busy" :style="{ inlineSize: percent(w.busy) + '%' }" /><i class="handing" :style="{ inlineSize: percent(w.dispatching) + '%' }" /></span></td>
        <td class="busy" :title="w.interval ? 'Since the last sample' : 'Since it started'">{{ percent(w.busy) }}</td>
        <td class="dispatch" :title="dispatchTitle(w)">{{ w.dispatch ? percent(w.dispatching) : "—" }}</td>
        <td class="copies" :title="copiesTitle(w)">{{ w.dispatch ? num(w.dispatch.copies.reduce((sum, c) => sum + c.count, 0)) : "—" }}</td>
        <td class="megabytes" :title="copiesTitle(w)">{{ w.dispatch ? num(w.dispatch.copies.reduce((sum, c) => sum + c.bytes, 0) / 1e6) : "—" }}</td>
        <td class="age" :title="ageTitle(w)">{{ num(w.frameAge?.lastMs) }}</td>
        <td class="drops" :title="w.drops.byReason.map(d => `${d.reason} ${d.count.toLocaleString()}`).join('\n') || 'No drops'">{{ num(w.drops.ratePerSec) }}</td>
      </tr>
    </tbody>
  </table>
</template>

<style scoped>
.workloads { inline-size: 100%; table-layout: fixed; border-collapse: collapse; font-size: .78rem; font-variant-numeric: tabular-nums; }
th, td { padding: 0 8px 0 0; block-size: 22px; text-align: end; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; border-block-end: 1px solid var(--bg-panel-alt); box-sizing: border-box; }
th { padding: 0; inline-size: 9ch; color: var(--text-muted); font-weight: 500; }
th button { inline-size: 100%; block-size: 22px; padding: 0 8px 0 0; border: 0; background: none; color: inherit; font: inherit; text-align: inherit; cursor: pointer; }
th button:hover, th[aria-sort] { color: var(--text-strong); }
th button:focus-visible { outline: 2px solid var(--accent-bright); outline-offset: -2px; }
.arrow { display: inline-block; inline-size: 1.4ch; text-align: end; }
th.name { inline-size: auto; }
.name, .state { text-align: start; }
.arrow:empty { display: inline-block; }
td.name { color: var(--text-strong); direction: rtl; }
th.state { inline-size: 10ch; }
td.state { color: var(--text-dim); }
th.load { inline-size: 88px; }
.track { display: flex; block-size: 6px; background: var(--bg-panel-alt); overflow: hidden; }
.track i { flex: none; }
i.busy { background: var(--accent-bright); }
i.handing { background: color-mix(in srgb, var(--accent-bright) 45%, transparent); }
.parked td { color: var(--text-faint); }
.gap.stall, .stalled .state { color: var(--warn); }
.saturated td { background: color-mix(in srgb, var(--danger) 14%, transparent); }
.saturated .state { color: var(--danger-text); font-weight: 700; }
.saturated i.busy { background: var(--danger-strong); }
.saturated i.handing { background: color-mix(in srgb, var(--danger-strong) 55%, transparent); }
</style>
