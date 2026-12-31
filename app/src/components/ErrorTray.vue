<!-- -------------------------------------------------
Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
This source code is licensed under the MIT license.
You may find the full license in project root directory.
--------------------------------------------------- -->
<!-- The title bar's tray of process-wide reports: the bounded, coalesced ring `client.ts` keeps, errors above warnings. -->
<script setup lang="ts">
import { computed, onUnmounted, ref, useTemplateRef, watch } from "vue";
import { alarmText } from "@lib/hardware-alarm";
import { showsReports } from "@lib/orchestrator/command-failure";
import CopyButton from "@src/connector/CopyButton.vue";
import UiButton from "@src/ui/UiButton.vue";
import UiPopover from "@src/ui/UiPopover.vue";
import "@src/ui/native-controls.css";
import { STATUS_ICON, type Status } from "@src/ui/status";
import { cameraNames, camerasByName } from "./camera-names";
import { controllerSession } from "./controller-session";
import StateGlyph from "./StateGlyph.vue";
import TitleBarButton from "./TitleBarButton.vue";
import { useHardwareAlarm } from "./use-hardware-alarm";
import {
  errorTray,
  dismissError,
  clearErrors,
  reportToTray,
  type ErrorReport,
} from "@lib/orchestrator/client";

showsReports();
const alarm = useHardwareAlarm();
watch(() => alarm.value && alarmText(alarm.value), text => { if (text) reportToTray("hardware", text); });

const open = ref(false);
const button = useTemplateRef<InstanceType<typeof TitleBarButton>>("button");
const count = computed(() => errorTray.length);
// Worst level present drives the badge/panel identity: any error = danger;
// only warnings = warn; empty = the --ok all-clear.
const hasError = computed(() => errorTray.some((r) => r.level === "error"));
const hasWarning = computed(() => errorTray.some((r) => r.level === "warning"));
const tone = computed<Status>(() => hasError.value ? "fault" : count.value ? "warning" : "ok");
const panelTitle = computed(() => {
  if (count.value === 0) return "All clear";
  if (!hasError.value) return "Warnings";
  return hasWarning.value ? "Errors & warnings" : "Errors";
});
// Errors above warnings (a busy warning must never bury a failure); the ring
// is newest-first, and the stable sort keeps that recency within each level.
const rows = computed(() =>
  [...errorTray].sort((a, b) =>
    a.level === b.level ? 0 : a.level === "error" ? -1 : 1,
  ),
);

const names = computed(() => cameraNames(controllerSession().telemetry.store?.records));
const named = (report: ErrorReport) => camerasByName(report.message, names.value);

const summary = computed(() => {
  const [newest] = errorTray;
  return newest ? `${count.value} report${count.value === 1 ? "" : "s"}\n${newest.scope}: ${named(newest)}` : "No recent errors";
});

// Live "age" clock — a 1 Hz tick so the relative timestamps stay current while
// the panel is open, without a per-row timer.
const now = ref(Date.now());
const clock = setInterval(() => (now.value = Date.now()), 1000);
onUnmounted(() => clearInterval(clock));

function ago(ts: number): string {
  const s = Math.max(0, Math.round((now.value - ts) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h`;
}

function dismiss(report: ErrorReport): void {
  dismissError(report);
  if (errorTray.length === 0) open.value = false;
}

// Per-row copy: the full report details as one plain-text line — ISO time of
// the most recent occurrence, scope, message, and the coalesce count.
function reportText(report: ErrorReport): string {
  const times = report.count > 1 ? ` (×${report.count})` : "";
  return `${new Date(report.lastAt).toISOString()} ${report.level.toUpperCase()} [${report.scope}] ${report.message}${times}`;
}

// Row identity: coalescing guarantees firstAt+scope+level+message uniqueness
// (a count bump keeps the object; scope alone can collide within one
// millisecond, and the same scope+message can exist at both levels).
const rowKey = (report: ErrorReport) =>
  `${report.firstAt}|${report.scope}|${report.level}|${report.message}`;

function clearAll(): void {
  clearErrors();
  open.value = false;
}
</script>

<template>
  <span class="error-tray ui-controls native-controls">
    <TitleBarButton ref="button" :icon="STATUS_ICON[hasError ? 'fault' : 'warning']!" :badge="count"
      :state="hasError ? 'error' : count ? 'warning' : 'idle'"
      :title="summary" />
    <UiPopover v-model:open="open" :anchor="button?.$el" :label="panelTitle" class="tray-popover">
      <div class="panel"><template v-if="open">
        <div class="panel-head" :class="tone">
          <StateGlyph :state="tone" />
          <span>{{ panelTitle }}</span>
          <UiButton class="push" variant="quiet" icon="clear-list" title="Clear all" aria-label="Clear all" :disabled="!count" @click="clearAll" />
        </div>
        <ul v-if="count" class="list">
          <li v-for="report in rows" :key="rowKey(report)" class="row" :class="report.level">
            <div class="row-main">
              <StateGlyph :state="report.level === 'error' ? 'fault' : 'warning'" :size="12" />
              <span class="scope">{{ report.scope }}</span>
              <span v-if="report.count > 1" class="times">×{{ report.count }}</span>
              <span class="age push">{{ ago(report.lastAt) }}</span>
              <CopyButton :text="reportText(report)" title="Copy report" />
              <UiButton variant="quiet" icon="close" title="Dismiss" aria-label="Dismiss" @click="dismiss(report)" />
            </div>
            <div class="message" :title="named(report) === report.message ? undefined : report.message">{{ named(report) }}</div>
          </li>
        </ul>
      </template></div>
    </UiPopover>
  </span>
</template>

<style scoped>
.error-tray { display: inline-flex; font-size: var(--fs-body); -webkit-app-region: no-drag; }
.tray-popover { padding: 0; overflow: hidden; }
.panel { display: flex; flex-direction: column; inline-size: min(48ch, 80vw); max-block-size: 60vh; line-height: var(--h-row); }
.panel-head { display: flex; align-items: center; gap: var(--sp-6); padding: var(--sp-4) var(--sp-4) var(--sp-4) var(--sp-8); font-weight: var(--fw-strong); }
.panel-head.ok { color: var(--ok); }
.panel-head.warning { color: var(--warn); }
.panel-head.fault { color: var(--danger-text); }
.push { margin-inline-start: auto; }
.list { list-style: none; margin: 0; padding: 0; overflow-y: auto; scrollbar-width: thin; }
.row { padding: var(--sp-2) var(--sp-4) var(--sp-4) var(--sp-8); border-block-start: 1px solid var(--border); border-inline-start: 2px solid var(--danger); }
.row.warning { border-inline-start-color: var(--warn); }
.row-main { display: flex; align-items: center; gap: var(--sp-6); }
.scope { min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.times, .age { color: var(--text-muted); font-variant-numeric: tabular-nums; white-space: nowrap; }
.message { color: var(--text-strong); white-space: pre-wrap; overflow-wrap: anywhere; user-select: text; }
</style>
