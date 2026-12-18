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
import UiButton from "../ui/UiButton.vue";
import UiIcon from "../ui/UiIcon.vue";
import ConfirmPopover from "../ui/ConfirmPopover.vue";
import type { Status } from "../ui/status";
import { calibrationTitle, pendingTitle } from "../components/controller-status";

const session = useSession(controller, "controller", { passive: true });
const t = session.telemetry;

const VALIDITY: Record<typeof t.calibration.state, Status> = {
  unknown: "idle",
  valid: "ok",
  reassigned: "warning",
  invalid: "fault",
};
const RESULT: Record<string, Status> = { match: "ok", mismatch: "fault", absent: "warning", unknown: "idle" };
const RECORD_STATUS: Record<StoredRecordInfo["status"], Status> = {
  ok: "ok",
  badCrc: "fault",
  badLength: "fault",
  unknownSchema: "warning",
  unknown: "idle",
};

const store = computed(() => (t.connected ? t.store : null));
const binding = computed(() => (t.connected ? t.binding : null));

/** Why store writes are refused right now; "" when they are allowed. */
const writeBlock = computed(() => {
  if (!t.connected) return "Controller disconnected";
  if (t.enabled) return "Disable the mirror drivers first";
  if (t.safeMode || store.value?.safeMode) return "Controller in safe mode";
  return "";
});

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
const reassigning = ref<BindingRole["role"] | null>(null);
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
  reassigning.value = null;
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
const roleColor = (role: string) => (THEME as Record<string, string>)[role] ?? "var(--text-dim)";
</script>

<template>
  <div class="controller-cal ui-controls">
    <h3 class="head">
      Controller
      <StateGlyph :state="VALIDITY[t.calibration.state]" :title="calibrationTitle(t.calibration)" />
      <span class="dim" :title="store ? `Store revision ${store.revision} · digest ${store.digest.toString(16)}` : undefined">
        {{ store ? `rev ${store.revision}` : "—" }}
      </span>
      <span class="pending" :class="{ hidden: !store?.pending }" :title="store?.pending ? pendingTitle(store.pending) : undefined">
        <span class="mark"></span>{{ store?.pending ?? 0 }}
      </span>
      <span v-if="store?.safeMode" class="flag warn" title="Controller in safe mode: enable and writes refused">safe mode</span>
      <span v-if="store?.storeIgnored" class="flag warn" title="Store ignored after repeated watchdog resets">ignored</span>
      <StateGlyph v-if="error" state="fault" :title="error" />
      <span class="actions">
        <UiButton icon="refresh" variant="quiet" title="Read the store and bind the open cameras again"
          :disabled="!t.connected" :pending="busy === 'Refresh'" @click="refresh" />
        <ConfirmPopover icon="reset" action="Restore from host copy" :disabled="!!writeBlock || !!busy"
          @confirm="restore" />
        <ConfirmPopover icon="discard" action="Format store" danger :disabled="!!writeBlock || !!busy"
          @confirm="format" />
      </span>
    </h3>

    <div v-if="binding" class="binding">
      <template v-for="row in binding.roles" :key="row.role">
        <span class="role" :style="{ color: roleColor(row.role) }">{{ row.role }}</span>
        <StateGlyph :state="row.result ? RESULT[row.result] ?? 'idle' : 'idle'" :title="row.result ?? 'not bound yet'" />
        <span class="serial" title="Bound serial">{{ row.bound ?? "—" }}</span>
        <span class="serial" :class="{ diff: row.open !== row.bound }" title="Open camera">
          {{ row.open !== row.bound ? `→ ${row.open ?? "—"}` : "" }}
        </span>
        <span class="flag" :class="{ hidden: !row.reassigned }" title="Bound by reassignment, not recalibrated">reassigned</span>
        <span class="row-actions">
          <template v-if="reassigning === row.role">
            <UiButton variant="primary" @click="reassign(row)">Reassign {{ row.bound ?? "—" }} → {{ row.open }}</UiButton>
            <UiButton variant="quiet" icon="close" title="Cancel" @click="reassigning = null" />
          </template>
          <UiButton v-else icon="arrow-swap" variant="quiet" :title="reassignTitle(row)"
            :disabled="!canReassign(row) || !!busy" @click="reassigning = row.role" />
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
            <td><StateGlyph :state="RECORD_STATUS[record.status]" :title="`${record.status} · schema ${record.schema}`" /></td>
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
  </div>
</template>

<style scoped lang="scss">
.controller-cal {
  margin-top: 2rem;
  padding-top: 1rem;
  border-top: 1px solid var(--border);
}
.head {
  display: flex;
  align-items: center;
  gap: 0.6ch;
  font-size: var(--fs-md);
  color: var(--text-dim);
  font-weight: 600;
  margin: 0 0 0.8rem;
  .dim {
    font-weight: 400;
    font-size: 0.8em;
  }
  .pending {
    display: inline-flex;
    align-items: center;
    gap: 0.4ch;
    font-weight: 400;
    font-size: 0.8em;
    color: var(--warn);
    font-variant-numeric: tabular-nums;
    &.hidden {
      visibility: hidden;
    }
    .mark {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: currentColor;
    }
  }
  .actions {
    margin-left: auto;
    display: flex;
    align-items: center;
    gap: 0.2ch;
  }
}
.dim {
  color: var(--text-faint);
}
.mono {
  font-family: var(--font-mono);
  font-variant-numeric: tabular-nums;
}
.flag {
  font-size: var(--fs-sm);
  font-weight: 400;
  color: var(--text-faint);
  border: 1px solid var(--border-muted);
  border-radius: 999px;
  padding: 0 0.6ch;
  &.warn {
    color: var(--warn);
    border-color: var(--warn);
  }
  &.hidden {
    visibility: hidden;
  }
}
.binding {
  display: grid;
  grid-template-columns: 2ch 14px max-content max-content max-content 1fr;
  align-items: center;
  gap: 0.3rem 1ch;
  margin-bottom: 0.8rem;
  font-size: var(--fs-sm);
  .role {
    font-weight: 700;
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
    gap: 0.3ch;
  }
}
table.records {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--fs-sm);
  th,
  td {
    text-align: left;
    padding: 0.2rem 0.8ch 0.2rem 0;
    border-bottom: 1px solid var(--bg-panel-alt);
  }
  th {
    color: var(--text-muted);
    font-weight: 500;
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
      background: var(--text-dim);
      border-color: var(--text-dim);
    }
  }
}
.payload {
  display: grid;
  grid-template-columns: max-content 1fr;
  gap: 0.1rem 1ch;
  padding: 0.3rem 0 0.3rem 1ch;
  overflow-wrap: anywhere;
}
</style>
