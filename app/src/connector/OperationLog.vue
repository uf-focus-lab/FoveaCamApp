<!--
  The connector's operation log: the last part of the connector window.
  spec: docs/spec/application/shared-ui.md#connector
-->
<script setup lang="ts">
import { titleWhileCut } from "@src/ui/cut-title";
import { computed, nextTick, onMounted, reactive, ref, useTemplateRef, watch } from "vue";
import { connectorJson } from "@lib/connector/log";
import type { Operation } from "@lib/connector/types";
import StateGlyph from "@src/components/StateGlyph.vue";
import UiSelect from "@src/ui/UiSelect.vue";
import UiButton from "@src/ui/UiButton.vue";
import CopyButton from "./CopyButton.vue";
import StopButton from "./StopButton.vue";
import { formatDuration, formatElapsed, involves, isRunning, operationStatus, participants, stoppable } from "./model";
import { useConnectorState } from "./use-connector";
import { useClock, useOperations } from "./use-operations";

const filter = defineModel<string>("filter", { default: "" });

const bridge = window.foveaBridge;
const state = useConnectorState();
const operations = useOperations();
const now = useClock();
const names = computed(() => [...new Set([...participants(state.value, operations.value), filter.value])].filter(Boolean));

const clearedThrough = ref(0);
const matching = computed(() => operations.value
  .filter(operation => operation.seq > clearedThrough.value && (!filter.value || involves(operation, filter.value))));
const faults = computed(() => matching.value.filter(operation => operationStatus(operation) === "fault"));
const faultsOnly = ref(false);
const rows = computed(() => faultsOnly.value ? faults.value : matching.value);

/** An open row holds the list still while it is read. */
const expanded = reactive(new Set<number>());
async function toggle(seq: number, row: HTMLElement) {
  if (expanded.delete(seq)) return;
  expanded.add(seq);
  await nextTick();
  row.parentElement?.scrollIntoView({ block: "nearest" });
}

const list = useTemplateRef<HTMLElement>("list");
const stuck = ref(true);
const following = computed(() => stuck.value && !expanded.size);
function measure() {
  const { scrollTop, scrollHeight, clientHeight } = list.value!;
  stuck.value = scrollHeight - scrollTop - clientHeight < 6;
}
async function toNewest() {
  expanded.clear();
  await nextTick();
  if (list.value) list.value.scrollTop = list.value.scrollHeight;
}
async function clear() {
  clearedThrough.value = operations.value.at(-1)?.seq ?? 0;
  await toNewest();
}
watch(rows, async () => {
  // A scroll of this frame has not fired its event yet.
  if (list.value) measure();
  if (following.value) await toNewest();
});
watch([filter, faultsOnly], toNewest);
onMounted(toNewest);

const clock = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit", minute: "2-digit", second: "2-digit", fractionalSecondDigits: 3, hourCycle: "h23",
});
const brief = (value: unknown) => value == null ? "" : connectorJson(value).slice(0, 200);
const duration = (operation: Operation, at: number) =>
  isRunning(operation) ? formatElapsed(at - operation.t) : formatDuration(operation.durationMs ?? 0);
const acked = ({ ackedAfterMs }: Operation) => ackedAfterMs === undefined ? "—" : formatDuration(ackedAfterMs);
function details(operation: Operation) {
  const { args, progress, result, error, status } = operation;
  const parts: [string, unknown][] = args == null ? [] : [["args", args]];
  if (isRunning(operation) && progress !== undefined) parts.push(["progress", progress]);
  if (status === "done") parts.push(["result", result]);
  if (error) parts.push(["error", error]);
  return parts.map(([label, value]) => {
    const line = connectorJson(value);
    return { label, text: line.length <= 72 ? line : JSON.stringify(value, null, 2) };
  });
}
</script>

<template>
  <section class="operation-log" aria-label="Operations">
    <div class="tools">
      <UiSelect v-model="filter" class="who-filter" :class="{ filtered: filter }" title="Filter by participant" label="Filter by participant" :options="[{ value: '', label: 'All' }, ...names.map(value => ({ value, label: value }))]" />
      <span class="count" title="Operations">{{ matching.length }}</span>
      <UiButton class="faults" :class="{ some: faults.length }" icon="error" title="Faults only" :aria-label="`Faults only, ${faults.length}`"
        :pressed="faultsOnly" :disabled="!faults.length && !faultsOnly" @click="faultsOnly = !faultsOnly">{{ faults.length }}</UiButton>
      <span class="fill"></span>
      <UiButton class="newest" variant="quiet" icon="chevron-down" title="Newest" aria-label="Newest" :disabled="following" @click="toNewest" />
      <UiButton variant="quiet" icon="clear-list" title="Clear this view" aria-label="Clear this view" :disabled="!rows.length" @click="clear" />
      <UiButton variant="quiet" icon="file-export" title="Export JSONL…" aria-label="Export JSONL" :disabled="!operations.length"
        @click="bridge.exportConnectorLog()" />
    </div>
    <div class="scroller">
      <div ref="list" class="list" tabindex="0" role="log" @scroll.passive="measure">
        <div v-for="op in rows" :key="op.seq" v-memo="[op, expanded.has(op.seq), isRunning(op) && now]" class="entry" :class="[operationStatus(op), { sent: op.status === 'sent' }]">
          <button type="button" class="row" :aria-expanded="expanded.has(op.seq)" @click="toggle(op.seq, $event.currentTarget as HTMLElement)">
            <span class="time">{{ clock.format(op.t) }}</span>
            <span class="who" @pointerenter="titleWhileCut">{{ op.who }}</span>
            <span class="arrow" aria-hidden="true">→</span>
            <span class="command" @pointerenter="titleWhileCut">{{ op.command }}</span>
            <span v-if="op.error" class="note" :title="op.error.message">{{ op.error.code }}</span>
            <span v-else class="note">{{ brief(isRunning(op) && op.progress !== undefined ? op.progress : op.args) }}</span>
            <span class="duration">{{ duration(op, now) }}</span>
            <StateGlyph v-if="!stoppable(op)" :state="operationStatus(op)" :size="12" :title="op.error?.message ?? op.status" />
          </button>
          <StopButton v-if="stoppable(op)" class="stop" :operation="op" />
          <div v-if="expanded.has(op.seq)" class="details">
            <div class="part"><span>acked</span><span class="acked">{{ acked(op) }}</span></div>
            <div v-for="part in details(op)" :key="part.label" class="part">
              <span>{{ part.label }}</span>
              <pre>{{ part.text }}</pre>
              <CopyButton :text="part.text" :title="`Copy ${part.label}`" />
            </div>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.operation-log { flex: 1 0 calc(7 * var(--h-caption)); display: flex; flex-direction: column; min-block-size: 0; font-size: var(--fs-body); line-height: var(--h-table-row); }
.tools { flex: none; display: flex; align-items: center; gap: var(--sp-6); padding: var(--sp-4) var(--sp-8); }
.who-filter { inline-size: 24ch; }
.filtered { color: var(--ui-accent); }
.count { min-inline-size: 4ch; color: var(--ui-muted); font-variant-numeric: tabular-nums; text-align: end; }
.faults { gap: var(--sp-4); min-inline-size: 8ch; padding: 0 var(--sp-4); justify-content: start; font-variant-numeric: tabular-nums; }
.faults.some { color: var(--danger-text); }
.fill { flex: 1; }
.scroller { container-type: inline-size; position: relative; flex: 1 1 0; min-block-size: 0; background: var(--bg-panel-alt); }
/* Whole rows: the newest stays at the bottom and the oldest is never cut. */
.list { position: absolute; inset: auto 0 0; block-size: round(down, 100%, var(--h-caption)); overflow-y: scroll; scrollbar-width: thin; }
.list:focus-visible { outline: 2px solid var(--ui-focus); outline-offset: -2px; }
.newest:not(:disabled) { color: var(--ui-accent); }
.entry { position: relative; content-visibility: auto; contain-intrinsic-size: auto var(--h-caption); }
.row {
  display: grid; grid-template-columns: 12ch minmax(11ch, 15ch) 1ch minmax(0, max-content) minmax(0, 1fr) 7ch 14px;
  align-items: center; gap: var(--sp-6); box-sizing: border-box; inline-size: 100%; block-size: var(--h-caption); padding: 0 var(--sp-12) 0 var(--sp-8); border: 0;
  background: none; color: var(--text-strong); font: var(--fs-label)/var(--h-caption) var(--ui-mono); text-align: start; white-space: nowrap; cursor: pointer;
}
.stop { position: absolute; inset: 0 var(--sp-8) auto auto; }
.row:hover { background: var(--ui-hover); }
.row[aria-expanded="true"] { background: var(--ui-surface); }
.row:focus-visible { outline: 2px solid var(--ui-focus); outline-offset: -2px; }
.row > span { overflow: hidden; text-overflow: ellipsis; }
.time, .duration, .arrow { color: var(--ui-muted); font-variant-numeric: tabular-nums; }
.duration { text-align: end; }
.command { color: var(--text); }
.note { color: var(--ui-muted); }
.fault .row { grid-template-columns: 12ch minmax(11ch, 15ch) 1ch minmax(0, max-content) minmax(max-content, 1fr) 7ch 14px; box-shadow: inset 2px 0 var(--danger-text); }
.fault .row:not(:hover, [aria-expanded="true"]) { background: var(--danger-bg); }
.warning .note { color: var(--warn); }
.fault .note { color: var(--danger-text); }
.details { padding: var(--sp-2) var(--sp-8) var(--sp-6) var(--sp-12); font-size: var(--fs-label); }
.part { display: grid; grid-template-columns: 8ch minmax(0, 1fr) var(--h-control); align-items: start; }
.part > span { color: var(--ui-muted); font: var(--fs-label)/var(--h-caption) var(--ui-mono); }
.part > .acked { inline-size: 7ch; color: var(--text-strong); font-variant-numeric: tabular-nums; text-align: end; }
/* Sent, not acknowledged yet: the ring is dotted and still. */
.sent :deep(.mark) { border: 1.5px dotted currentColor; animation: none; }
pre {
  max-block-size: calc(9 * var(--h-table-row)); margin: var(--sp-2) 0; overflow: auto; color: var(--text-strong); font: var(--fs-label)/var(--h-table-row) var(--ui-mono);
  white-space: pre-wrap; overflow-wrap: anywhere; user-select: text;
}
/* The bar and four entries. */
@media (max-height: 420px) { .operation-log { flex-basis: calc(var(--h-control) + 2 * var(--sp-4) + 4 * var(--h-caption)); } }
</style>
