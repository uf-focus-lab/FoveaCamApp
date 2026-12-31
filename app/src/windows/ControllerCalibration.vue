<!-- Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license. -->
<!-- Settings › Device: the calibration stored on the controller — binding
     against the open cameras, stored records, reassignment, restore, format.
     spec: docs/spec/orchestration/calibration-store.md -->
<script setup lang="ts">
import { computed, ref } from "vue";
import "../ui/controls.css";
import { useSession } from "@lib/orchestrator/client";
import {
  controller,
  type ControllerBinding,
  type StoredRecordDetail,
  type StoredRecordInfo,
} from "@lib/orchestrator/contracts";
import { THEME } from "@lib/camera-config";
import StateGlyph from "../components/StateGlyph.vue";
import PendingWrites from "../components/PendingWrites.vue";
import UiButton from "../ui/UiButton.vue";
import UiPanel from "../ui/UiPanel.vue";
import UiIcon from "../ui/UiIcon.vue";
import ConfirmPopover from "../ui/ConfirmPopover.vue";
import { bindStatus, calibrationStatus, recordStatus } from "../components/controller-status";

const session = useSession(controller, "controller");
const t = session.telemetry;

const validity = computed(() => calibrationStatus(t));
const store = computed(() => (t.connected ? t.store : null));
const binding = computed(() => (t.connected ? t.binding : null));

/** Why store writes are refused right now; "" when they are allowed. */
const writeBlock = computed(() => {
  if (!t.connected) return "Controller disconnected";
  if (t.enabled) return "Disable the mirror drivers first";
  if (t.safeMode || store.value?.safeMode) return "Controller in safe mode";
  return "";
});
/** Why store actions are unavailable right now; "" when they are available. */
const actionBlock = computed(() => writeBlock.value || (busy.value ? `${busy.value} running` : ""));
const refreshBlock = computed(() =>
  !t.connected ? "Controller disconnected" : busy.value ? `${busy.value} running` : "");

const busy = ref<string | null>(null);
const error = ref<string | null>(null);
async function run(name: string, action: () => Promise<unknown>) {
  if (busy.value) return;
  busy.value = name;
  error.value = null;
  try {
    await action();
  } catch (e) {
    error.value = `${name}: ${e instanceof Error ? e.message : String(e)}`;
  } finally {
    busy.value = null;
  }
}

const refresh = () => run("Refresh", () => session.call("refreshStore", undefined));
const restore = () => run("Restore", () => session.call("restoreStore", undefined));
const format = () => run("Format", () => session.call("formatStore", undefined));

type BindingRole = ControllerBinding["roles"][number];
function canReassign(row: BindingRole): boolean {
  return !writeBlock.value && row.open !== null && row.open !== row.bound;
}
function reassignTitle(row: BindingRole): string {
  if (writeBlock.value) return writeBlock.value;
  if (row.open === null) return `No ${row.role} camera open`;
  if (row.open === row.bound) return `${row.role} already bound to ${row.open}`;
  return `Reassign ${row.role} to ${row.open}`;
}
function reassign(row: BindingRole) {
  void run("Reassign", () => session.call("reassignCamera", { role: row.role, serial: String(row.open) }));
}

const expanded = ref<string | null>(null);
const detail = ref<StoredRecordDetail | null>(null);
async function toggleRecord(record: StoredRecordInfo) {
  if (expanded.value === record.id) {
    expanded.value = null;
    return;
  }
  expanded.value = record.id;
  detail.value = null;
  await run("Read", async () => {
    const result = await session.call("readRecord", record.id);
    if (expanded.value === record.id) detail.value = result;
  });
}

function formatValue(value: unknown): string {
  if (typeof value === "number") return Number.isInteger(value) ? String(value) : value.toPrecision(6);
  if (Array.isArray(value)) return value.map(formatValue).join(" ");
  if (value && typeof value === "object")
    return Object.entries(value).map(([k, v]) => `${k} ${formatValue(v)}`).join(" · ");
  return String(value);
}
const payloadRows = computed(() => Object.entries(detail.value?.payload ?? {}).map(([k, v]) => [k, formatValue(v)]));

const subject = (s: StoredRecordInfo["subject"]) => (typeof s === "number" ? `#${s}` : s);
const roleColor = (role: string) => (THEME as Record<string, string>)[role] ?? "var(--text-strong)";
</script>

<template>
  <UiPanel class="controller-cal ui-controls" title="Controller" line>
    <template #head>
      <StateGlyph :state="validity.state" :title="validity.title" />
      <span class="dim" :title="store ? `Store revision ${store.revision} · digest ${store.digest.toString(16)}` : undefined">
        {{ store ? `rev ${store.revision}` : "—" }}
      </span>
      <PendingWrites :count="store?.pending ?? 0" />
      <span class="flag warn" :class="{ hidden: !store?.safeMode }" title="Controller in safe mode: enable and writes refused">safe mode</span>
      <span class="flag warn" :class="{ hidden: !store?.storeIgnored }" title="Store ignored after repeated watchdog resets">ignored</span>
      <StateGlyph :class="{ hidden: !error }" state="fault" :title="error ?? undefined" />
      <span class="actions">
        <UiButton icon="refresh" variant="quiet" :title="refreshBlock || 'Read the store and bind the open cameras again'"
          :disabled="!!refreshBlock" :pending="busy === 'Refresh'" @click="refresh" />
        <ConfirmPopover icon="reset" action="Restore from host copy" danger :disabled="!!actionBlock"
          :disabled-reason="actionBlock" @confirm="restore" />
        <ConfirmPopover icon="trash" action="Format store" danger :disabled="!!actionBlock"
          :disabled-reason="actionBlock" @confirm="format" />
      </span>
    </template>

    <div v-if="binding" class="binding">
      <template v-for="row in binding.roles" :key="row.role">
        <span class="role" :style="{ color: roleColor(row.role) }">{{ row.role }}</span>
        <StateGlyph :state="bindStatus(row.result).state" :title="bindStatus(row.result).title" />
        <span class="serial" title="Bound serial">{{ row.bound ?? "—" }}</span>
        <span class="serial" :class="{ diff: row.open !== row.bound }" title="Open camera">
          {{ row.open !== row.bound ? `→ ${row.open ?? "—"}` : "" }}
        </span>
        <span class="flag" :class="{ hidden: !row.reassigned }" title="Bound by reassignment, not recalibrated">reassigned</span>
        <span class="row-actions">
          <ConfirmPopover icon="arrow-swap" :action="`Reassign ${row.role} → ${row.open ?? '—'}`" danger
            :disabled="!canReassign(row) || !!busy" :disabled-reason="busy ? `${busy} running` : reassignTitle(row)"
            @confirm="reassign(row)" />
        </span>
      </template>
    </div>

    <table v-if="store" class="records">
      <thead>
        <tr>
          <th>kind</th>
          <th>subject</th>
          <th>id</th>
          <th>camera</th>
          <th><span title="Record status">status</span></th>
          <th><span class="icon-head" title="Named by the binding"><UiIcon name="link" :size="12" /></span></th>
          <th><span class="icon-head" title="Host copy kept"><UiIcon name="folder" :size="12" /></span></th>
          <th><span class="icon-head" title="Local calibration record with this ID"><UiIcon name="table" :size="12" /></span></th>
        </tr>
      </thead>
      <tbody>
        <template v-for="record in store.records" :key="record.index">
          <tr class="record" :class="{ open: expanded === record.id }" @click="toggleRecord(record)">
            <td>{{ record.kind }}</td>
            <td :style="{ color: roleColor(String(record.subject)) }">{{ subject(record.subject) }}</td>
            <td class="mono" :title="record.id">{{ record.id.slice(0, 8) }}</td>
            <td class="mono">{{ record.cameraSerial || "" }}</td>
            <td><StateGlyph :state="recordStatus(record).state" :title="recordStatus(record).title" /></td>
            <td><span class="dot" :class="{ on: record.bound }"></span></td>
            <td><span class="dot" :class="{ on: record.hostCopy }"></span></td>
            <td><span class="dot" :class="{ on: record.local }"></span></td>
          </tr>
          <tr v-if="expanded === record.id" class="detail">
            <td colspan="8">
              <div v-if="payloadRows.length" class="payload">
                <template v-for="[key, value] in payloadRows" :key="key">
                  <span class="dim">{{ key }}</span>
                  <span class="mono">{{ value }}</span>
                </template>
              </div>
              <span v-else class="dim">—</span>
            </td>
          </tr>
        </template>
        <tr v-if="store.records.length === 0">
          <td colspan="8" class="dim">—</td>
        </tr>
      </tbody>
    </table>
  </UiPanel>
</template>

<style scoped lang="scss">
.hidden { visibility: hidden; }
.actions:not(:hover, :focus-within), .row-actions:not(:hover, :focus-within) { --ui-danger: var(--text-muted); }
.actions { margin-inline-start: auto; display: flex; gap: var(--sp-2); }
.dim {
  color: var(--text-faint);
  font-size: var(--fs-label);
}
.mono {
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
}
.flag {
  font-size: var(--fs-label);
  font-weight: var(--fw-text);
  color: var(--text-faint);
  border: 1px solid var(--border-muted);
  border-radius: var(--sp-12);
  padding: 0 var(--sp-4);
  &.warn {
    color: var(--warn);
    border-color: var(--warn);
  }
}
.binding {
  display: grid;
  grid-template-columns: 2ch 14px max-content max-content max-content 1fr;
  align-items: center;
  gap: var(--sp-2) var(--sp-6);
  font-size: var(--fs-label);
  .role {
    font-weight: var(--fw-strong);
  }
  .serial {
    font-family: var(--font-mono);
    font-variant-numeric: tabular-nums;
    &.diff {
      color: var(--warn);
    }
  }
  .row-actions {
    display: flex;
    justify-content: flex-end;
    gap: var(--sp-2);
  }
}
table.records {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--fs-label);
  th,
  td {
    text-align: left;
    block-size: var(--h-row);
    padding: 0 var(--sp-6) 0 0;
    border-bottom: 1px solid var(--bg-panel-alt);
  }
  th {
    color: var(--text-muted);
    font-weight: var(--fw-text);
  }
  tr.record {
    cursor: pointer;
    &:hover,
    &.open {
      background: var(--tint-1);
    }
  }
  .dot {
    display: inline-block;
    width: 7px;
    height: 7px;
    border-radius: 50%;
    border: 1.5px solid var(--border-muted);
    box-sizing: border-box;
    &.on {
      background: var(--text-strong);
      border-color: var(--text-strong);
    }
  }
}
.payload {
  display: grid;
  grid-template-columns: max-content 1fr;
  gap: var(--sp-2) var(--sp-6);
  padding: var(--sp-4) 0 var(--sp-4) var(--sp-6);
  overflow-wrap: anywhere;
}
</style>
