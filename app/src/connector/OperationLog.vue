<!--
  The connector's operation log: one component for the titlebar popup and the log window.
  spec: docs/spec/application/shared-ui.md#connector
-->
<script setup lang="ts">
import { computed, nextTick, onMounted, reactive, ref, useTemplateRef, watch } from "vue";
import { connectorJson } from "@lib/connector/log";
import type { Operation } from "@lib/connector/types";
import StateGlyph from "@src/components/StateGlyph.vue";
import UiButton from "@src/ui/UiButton.vue";
import CopyButton from "./CopyButton.vue";
import { formatDuration, formatElapsed, involves, OPERATION_STATUS, participants } from "./model";
import { useClock, useConnectorState, useOperations } from "./use-connector";

defineProps<{ windowButton?: boolean }>();
const filter = defineModel<string>("filter", { default: "" });

const bridge = window.foveaBridge;
const state = useConnectorState();
const operations = useOperations();
const now = useClock();
const names = computed(() => [...new Set([...participants(state.value, operations.value), filter.value])].filter(Boolean));

const clearedThrough = ref(0);
const rows = computed(() => operations.value
  .filter(operation => operation.seq > clearedThrough.value && (!filter.value || involves(operation, filter.value))));
function clear() { clearedThrough.value = operations.value.at(-1)?.seq ?? 0; }

const expanded = reactive(new Set<number>());
function toggle(seq: number) { if (!expanded.delete(seq)) expanded.add(seq); }

const list = useTemplateRef<HTMLElement>("list");
const stuck = ref(true);
function measure() {
  const { scrollTop, scrollHeight, clientHeight } = list.value!;
  stuck.value = scrollHeight - scrollTop - clientHeight < 6;
}
function toNewest() { list.value!.scrollTop = list.value!.scrollHeight; }
watch(rows, async () => {
  // A scroll of this frame has not fired its event yet.
  if (list.value) measure();
  if (!stuck.value) return;
  await nextTick();
  if (list.value) toNewest();
});
watch(filter, async () => { stuck.value = true; await nextTick(); toNewest(); });
onMounted(toNewest);

const clock = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit", minute: "2-digit", second: "2-digit", fractionalSecondDigits: 3, hourCycle: "h23",
});
const brief = (value: unknown) => connectorJson(value).slice(0, 80);
const duration = ({ status, t, durationMs }: Operation, at: number) =>
  status === "running" ? formatElapsed(at - t) : formatDuration(durationMs ?? 0);
function details({ args, progress, result, error, status }: Operation) {
  const parts: [string, unknown][] = [["args", args]];
  if (status === "running" && progress !== undefined) parts.push(["progress", progress]);
  if (status === "ok") parts.push(["result", result]);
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
      <select v-model="filter" aria-label="Filter by participant" :class="{ filtered: filter }">
        <option value="">All</option>
        <option v-for="name in names" :key="name" :value="name">{{ name }}</option>
      </select>
      <span class="count">{{ rows.length }}</span>
      <span class="fill"></span>
      <UiButton variant="quiet" icon="clear-list" title="Clear this view" aria-label="Clear this view" :disabled="!rows.length" @click="clear" />
      <UiButton variant="quiet" icon="file-export" title="Export JSONL…" aria-label="Export JSONL" :disabled="!operations.length"
        @click="bridge.exportConnectorLog()" />
      <UiButton v-if="windowButton" variant="quiet" icon="expand" title="Open in window" aria-label="Open in window"
        @click="bridge.openTelemetryWindow()" />
    </div>
    <div class="scroller">
      <div ref="list" class="list" tabindex="0" role="log" @scroll.passive="measure">
        <div v-for="op in rows" :key="op.seq" v-memo="[op, expanded.has(op.seq), op.status === 'running' && now]" class="entry" :class="op.status">
          <button type="button" class="row" :aria-expanded="expanded.has(op.seq)" @click="toggle(op.seq)">
            <span class="time">{{ clock.format(op.t) }}</span>
            <span class="who" :title="op.who">{{ op.who }}</span>
            <span class="arrow" aria-hidden="true">→</span>
            <span class="command" :title="op.command">{{ op.command }}</span>
            <span v-if="op.error" class="note" :title="op.error.message">{{ op.error.code }}</span>
            <span v-else class="note">{{ op.status === "running" && op.progress !== undefined ? brief(op.progress) : "" }}</span>
            <span class="duration">{{ duration(op, now) }}</span>
            <StateGlyph :state="OPERATION_STATUS[op.status]" :size="12" :title="op.error?.message ?? op.status" />
          </button>
          <div v-if="expanded.has(op.seq)" class="details">
            <div v-for="part in details(op)" :key="part.label" class="part">
              <span>{{ part.label }}</span>
              <pre>{{ part.text }}</pre>
              <CopyButton icon="copy" :text="part.text" :title="`Copy ${part.label}`" />
            </div>
          </div>
        </div>
      </div>
      <UiButton v-if="!stuck" class="newest" icon="chevron-down" title="Newest" aria-label="Newest" @click="toNewest" />
    </div>
  </section>
</template>

<style scoped>
.operation-log { flex: 1 0 140px; display: flex; flex-direction: column; min-block-size: 0; font-size: 12px; line-height: 16px; }
.tools { flex: none; display: flex; align-items: center; gap: 6px; padding: 3px 8px; }
.tools select {
  box-sizing: border-box; block-size: 22px; max-inline-size: 180px; padding: 0 4px; border: 1px solid var(--ui-border);
  border-radius: var(--ui-radius); background: var(--ui-bg); color: inherit; font: inherit;
}
.tools select.filtered { border-color: var(--ui-accent); }
.count { color: var(--ui-muted); font-variant-numeric: tabular-nums; }
.fill { flex: 1; }
.scroller { position: relative; flex: 1 1 0; min-block-size: 0; background: var(--bg-panel-alt); }
.list { position: absolute; inset: 0; overflow-y: scroll; }
.list:focus-visible { outline: 2px solid var(--ui-focus); outline-offset: -2px; }
.newest { position: absolute; inset: auto 20px 8px auto; }
.entry { content-visibility: auto; contain-intrinsic-size: auto 20px; }
.row {
  display: grid; grid-template-columns: 12ch minmax(0, max-content) auto minmax(0, 1fr) minmax(0, max-content) 7ch 14px;
  align-items: center; gap: 6px; box-sizing: border-box; inline-size: 100%; block-size: 20px; padding: 0 8px; border: 0;
  background: none; color: var(--text-dim); font: 11px/20px var(--ui-mono); text-align: start; white-space: nowrap; cursor: pointer;
}
.row:hover { background: var(--ui-hover); }
.row[aria-expanded="true"] { background: var(--ui-surface); }
.row:focus-visible { outline: 2px solid var(--ui-focus); outline-offset: -2px; }
.row > span { overflow: hidden; text-overflow: ellipsis; }
.time, .duration, .arrow { color: var(--ui-muted); font-variant-numeric: tabular-nums; }
.duration { text-align: end; }
.command { color: var(--text); }
.note { color: var(--ui-muted); }
.error .note { color: var(--danger-text); }
.details { padding: 2px 8px 6px calc(12ch + 6px); font-size: 11px; }
.part { display: grid; grid-template-columns: 52px minmax(0, 1fr) 24px; align-items: start; }
.part > span { color: var(--ui-muted); line-height: 20px; }
pre {
  max-block-size: 132px; margin: 2px 0; overflow: auto; color: var(--text-dim); font: 11px/16px var(--ui-mono);
  white-space: pre-wrap; overflow-wrap: anywhere; user-select: text;
}
</style>
