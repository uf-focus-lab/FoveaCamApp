<!-- ---------------------------------------------------------
 * Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
 * This source code is licensed under the MIT license.
 * You may find the full license in project root directory.
 --------------------------------------------------------- -->

<!-- The profiler window — read-only over existing telemetry. `system` is the
     always-on session; controller and pipes are passive observers so
     opening the profiler never starts actuation loops or camera taps.
     spec: docs/spec/orchestration/profiler-graph.md (per-instance binding: #binding) -->

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import {
  useSession,
  rendererLoopLag,
  orchestratorSpans,
  dumpPerfSnapshot,
  orchestratorDown,
} from "@lib/orchestrator/client";
import { readUrlParam } from "@lib/url-state";
import { PROFILER_INSTANCE_PARAM, PROFILER_SESSION_PARAM } from "@lib/windows";
import { profilerSubtitle, describeSessionEnd } from "./binding";
import {
  system,
  controller,
  type MotionLaneStat,
  type PerfSnapshot,
  type Span,
} from "@lib/orchestrator/contracts";
import { stateOf, workloadRows, type WorkloadRow } from "./workload-view";
import WorkloadTable from "./WorkloadTable.vue";
import StateGlyph from "../components/StateGlyph.vue";
import type { InstanceExits } from "@lib/orchestrator/instance-exits";
import { exitGroups } from "./exit-view";
import { pipes } from "@lib/orchestrator/pipe-contract";
import type { GraphTopology } from "@lib/orchestrator/graph-contract";
import { deriveTopology, selectTopology } from "./graph-view";
import {
  REPORT_INTERVAL_KEY,
  REPORT_INTERVAL_OPTIONS,
  parseReportInterval,
} from "./graph-interactions";
import GraphPanel from "./GraphPanel.vue";
import { DISARM_REASON } from "../components/controller-status";
import ProfileMark from "../components/ProfileMark.vue";
import { THEME } from "@lib/camera-config";
import Sparkline from "../components/Sparkline.vue";
import TitleBar from "../components/TitleBar.vue";
import { overlay } from "../components/Overlay.vue";
import SnapshotOverlay, { snapshotResult } from "./SnapshotOverlay.vue";
import { FontAwesomeIcon as Icon } from "@fortawesome/vue-fontawesome";
import {
  faFileExport,
  faFolderOpen,
  faSpinner,
  faThumbtack,
} from "@fortawesome/free-solid-svg-icons";

// Shared window chrome: the profiler BrowserWindow uses the same
// hidden-titlebar overlay as every other window class.
const titleBarHeight = ref(0);

// Per-instance binding: this window pinned AT OPEN to exactly one orchestrator
// instance — the ids ride the URL and are IMMUTABLE for the window's life. The
// connect broker (main) routes us to that instance and NOTHING else; when it
// dies we freeze here with everything already collected and never re-attach.
const boundInstanceId = readUrlParam(PROFILER_INSTANCE_PARAM);
const boundSession = readUrlParam(PROFILER_SESSION_PARAM);
const subtitle = computed(() =>
  profilerSubtitle(boundSession, boundInstanceId),
);

// Frozen "session ended/crashed" state: `orchestratorDown` is set once main
// pushes the typed down report for OUR instance (delivered whether it dies
// while we watch or was already dead when we connected — the broker replays
// it). Once set we stop polling entirely (no reconnect, no error spam) and keep
// the accumulated graphs/meters/clocks/spans browsable.
const sessionEnded = computed(() => orchestratorDown.value !== null);
const endState = computed(() =>
  orchestratorDown.value ? describeSessionEnd(orchestratorDown.value) : null,
);

const sys = useSession(system, "system");
const ctrl = useSession(controller, "controller", { passive: true });
const motion = computed(() => ctrl.telemetry.motion);

const controllerState = computed(() => {
  const t = ctrl.telemetry;
  if (t.safeMode) return "safe mode";
  if (!t.connected) return "disconnected";
  return t.enabled ? "enabled" : "connected";
});
const controllerTone = computed(() => {
  const t = ctrl.telemetry;
  if (t.safeMode) return "warn";
  return t.connected ? (t.enabled ? "ok" : "") : "dim";
});
const grant = computed(() => (ctrl.telemetry.connected ? ctrl.telemetry.grant : null));
const disarmTooltip = computed(() => DISARM_REASON[ctrl.telemetry.disarm]);
const LANE_TONE: Record<MotionLaneStat["state"], string> = {
  idle: "dim",
  streaming: "ok",
  restarting: "warn",
  disabled: "dim",
  faulted: "fault",
};

/** Soft fails are ordinary queuing unless they keep coming. */
const softFail = { count: null as number | null, grew: ref(false) };
function watchSoftFail(): void {
  const { connected, serialPressure } = ctrl.telemetry, count = connected ? serialPressure.txSoftFail : null;
  softFail.grew.value = count !== null && softFail.count !== null && count > softFail.count;
  softFail.count = count;
}

/** The controller's link; "—" for what nothing measured. */
const serialRows = computed(() => {
  const { connected, serialRate, serialPressure: { outqSupported, outqBytes, outqHighWater, txSoftFail, ackRttMs } } = ctrl.telemetry;
  const rate = (bytes: number, packets: number) => connected ? `${Math.round(bytes).toLocaleString()} B/s · ${fmt(packets)} pkt/s` : "—";
  return [
    { label: "tx", text: rate(serialRate.txBytesPerSec, serialRate.txPacketsPerSec) },
    { label: "rx", text: rate(serialRate.rxBytesPerSec, serialRate.rxPacketsPerSec) },
    { label: "outq", title: "Output queue (high water)", text: connected && outqSupported ? `${outqBytes} B (${outqHighWater} B)` : "—" },
    { label: "soft-fail", title: "Writes the serial port could not take whole at once, since the connection opened; the rest was queued and sent in order. Amber while the count grows", text: connected ? `${txSoftFail}` : "—", warn: softFail.grew.value },
    { label: "ACK RTT", title: `p50 / p95 / max over ${ackRttMs.count} samples; baseline p50`,
      text: connected && ackRttMs.count ? `${[ackRttMs.p50, ackRttMs.p95, ackRttMs.max].map((ms) => fmt(ms, 2)).join(" / ")} ms (${fmt(ackRttMs.baselineP50, 2)})` : "—" },
  ] as { label: string; title?: string; text: string; warn?: boolean }[];
});

const HISTORY = 60; // ~60 samples at the 1s poll tick below = 1 min window

function history(): number[] {
  return [];
}

const orchLoopLag = ref<number[]>(history());
const rendLoopLag = ref<number[]>(history());
const depthL = ref<number[]>(history());
const depthR = ref<number[]>(history());
const clockResidual = ref<number[]>(history());

function push(hist: { value: number[] }, v: number): void {
  hist.value = [...hist.value, v].slice(-HISTORY);
}

const snapshot = ref<PerfSnapshot | null>(null);
const spans = ref<Span[]>([]);
const prev = { snapshot: null as PerfSnapshot | null, t: 0 };

type Rate = {
  topic: string;
  hz: number;
  coalescePct: number;
  bytesPerSec: number;
};
const rates = ref<Rate[]>([]);

// Uniform per-workload sections — the transform is
// pure (`./workload-view.ts`, unit-tested); this component only renders it.
// Fed from the same 1 Hz `perfSnapshot` poll + `prev` diff the channel-rate
// table already uses — no new wire messages.
const workloads = ref<WorkloadRow[]>([]);

const saturated = computed(() => workloads.value.filter((w) => stateOf(w) === "saturated").length);

// Pipeline graph. STAGE 2: the orchestrator
// SERVES the topology (`graphTopology()`, riding `PerfSnapshot.graph` —
// exact byte rates from bytesTotal deltas, consumer sinks, session wirings);
// the Stage-1 renderer-side derivation (`deriveTopology`, pure + unit-tested,
// same 1 Hz workload rows + advertised pipes) remains the FALLBACK for an
// older orchestrator / graph builder not injected. Passive subscription:
// discovery state only, no pipe connects (fallback input).
const pipesSession = useSession(pipes, "pipes", { passive: true });
const graphSeq = ref(0);
const graphTopology = ref<GraphTopology | null>(null);

function computeRates(cur: PerfSnapshot): Rate[] {
  const now = Date.now();
  const dtSec = prev.snapshot ? Math.max(0.001, (now - prev.t) / 1000) : 0;
  const out: Rate[] = [];
  for (const [t, s] of Object.entries(cur.frames)) {
    const p = prev.snapshot?.frames[t];
    const sentDelta = p ? s.sent - p.sent : 0;
    const offeredDelta = p ? s.offered - p.offered : 0;
    const coalescedDelta = p ? s.coalesced - p.coalesced : 0;
    const bytesDelta = p ? s.bytes - p.bytes : 0;
    out.push({
      topic: t,
      hz: p && dtSec > 0 ? sentDelta / dtSec : 0,
      coalescePct: offeredDelta > 0 ? (100 * coalescedDelta) / offeredDelta : 0,
      bytesPerSec: p && dtSec > 0 ? bytesDelta / dtSec : 0,
    });
  }
  return out.sort((a, b) => a.topic.localeCompare(b.topic));
}

let timer: ReturnType<typeof setInterval> | null = null;

function stopPolling(): void {
  if (timer) clearInterval(timer);
  timer = null;
}

async function tick(): Promise<void> {
  // Session gone — freeze: keep the last-collected data on screen, poll no more
  // (the channel is dead; retrying only spams the console). Idempotent guard so
  // an in-flight tick that raced the down report also bails.
  if (sessionEnded.value) {
    stopPolling();
    return;
  }
  watchSoftFail();
  push(orchLoopLag, sys.telemetry.loopLag.mean);
  push(rendLoopLag, rendererLoopLag.stats.mean);
  if (motion.value) {
    push(depthL, motion.value.lanes[0].depthUs / 1000);
    push(depthR, motion.value.lanes[1].depthUs / 1000);
    push(clockResidual, motion.value.clock.residualUs);
  }
  spans.value = [...orchestratorSpans].slice(-50).reverse();
  try {
    const s = await sys.call("perfSnapshot", undefined);
    rates.value = computeRates(s);
    workloads.value = workloadRows(
      s.workloads ?? {},
      prev.snapshot?.workloads ?? null,
      new Map(s.graph?.nodes.map((n) => [n.id, n])),
    );
    graphTopology.value = selectTopology(s.graph, () =>
      deriveTopology(
        workloads.value,
        pipesSession.state.pipes,
        ++graphSeq.value,
        Date.now(),
      ),
    );
    prev.snapshot = s;
    prev.t = Date.now();
    snapshot.value = s;
    // Server ring is the superset — covers spans that fired before this
    // window opened (the live topic.span feed cannot back-fill).
    if (s.spans?.length) spans.value = [...s.spans].slice(-50).reverse();
  } catch {
    // Orchestrator not reachable yet (e.g. this window opened before the
    // channel connected) — next tick retries.
  }
}

// Nav-bar pin toggle: keep the profiler above every other window
// (setAlwaysOnTop via the bridge). Persisted in localStorage so the choice
// survives reopen/reload; re-applied on mount (main only knows what we say).
const PIN_KEY = "profiler:pinned";
const pinned = ref(localStorage.getItem(PIN_KEY) === "1");
function togglePinned(): void {
  pinned.value = !pinned.value;
  localStorage.setItem(PIN_KEY, pinned.value ? "1" : "0");
  window.foveaBridge.setWindowPinned(pinned.value);
}

// Configurable report rate: how often the profiler polls `perfSnapshot`.
// This bounds how often edge stats (incl. max packet interval) are SAMPLED —
// the meters' capture windows are unaffected. Persisted so the choice
// survives reopen/reload.
const reportIntervalMs = ref(
  parseReportInterval(localStorage.getItem(REPORT_INTERVAL_KEY)),
);
function restartTimer(): void {
  stopPolling();
  if (sessionEnded.value) return; // frozen — never poll a dead session
  timer = setInterval(() => void tick(), reportIntervalMs.value);
}
watch(reportIntervalMs, (ms) => {
  localStorage.setItem(REPORT_INTERVAL_KEY, String(ms));
  restartTimer();
});
// The instant our instance goes down, freeze polling — no reconnect attempts.
watch(sessionEnded, (ended) => {
  if (ended) stopPolling();
});

onMounted(() => {
  void tick();
  restartTimer();
  if (pinned.value) window.foveaBridge.setWindowPinned(true);
});
onUnmounted(stopPolling);

// Export → result popup: the written path (or the failure) shows in a
// title-bar overlay (SnapshotOverlay, same mechanism as the recorder's
// RecordControls) instead of transient button-label states.
const exporting = ref(false);
async function exportSnapshot(): Promise<void> {
  // Capturing a NEW snapshot needs a live orchestrator (it fetches
  // `system.perfSnapshot`); once the session ended the button is disabled — the
  // already-collected data on screen stays browsable, it just can't grow.
  if (exporting.value || sessionEnded.value) return;
  exporting.value = true;
  try {
    snapshotResult.value = { path: await dumpPerfSnapshot() };
  } catch (e) {
    console.error(e);
    snapshotResult.value = { error: String(e) };
  } finally {
    exporting.value = false;
    overlay.value = { overlay: SnapshotOverlay };
  }
}

async function openSnapshotFolder(): Promise<void> {
  try {
    await window.foveaBridge.openPerfSnapshotFolder();
  } catch (e) {
    console.error(e);
  }
}

function fmt(v: number, digits = 1): string {
  return Number.isFinite(v) ? v.toFixed(digits) : "-";
}

const exits = ref<InstanceExits | null>(null);
async function readExits(): Promise<void> {
  try {
    exits.value = await window.foveaBridge.getInstanceExits();
  } catch (e) {
    console.error(e);
  }
}
onMounted(readExits);
watch(sessionEnded, readExits);
const exitCounts = computed(() => exits.value && exitGroups(exits.value));
const unackedTitle = "Instances that ended without confirming mirrors disarmed and cameras closed";
const exitsTooltip = computed(() => exits.value
  ? [`Since ${new Date(exits.value.since).toLocaleString()}`,
      ...(exits.value.setAside ? [`Earlier counts unreadable, kept in ${exits.value.setAside}`] : [])].join("\n")
  : "");

// Clock-calibration health — offsets are raw ns
// bigints stringified over the wire; render ms with µs jitter (>500µs jitter
// flags the row: the estimator's confidence is poor).
const clockRows = computed(() => {
  const clocks = snapshot.value?.clocks ?? {};
  return Object.entries(clocks).map(([id, c]) => ({
    id,
    method: c.method,
    offsetMs: (Number(BigInt(c.offsetNs) / 1000n) / 1000).toFixed(3),
    jitterUs: Math.round(Number(BigInt(c.jitterNs)) / 1000),
    samples: c.samples,
  }));
});

// Tabs: the ~12-section scroll splits into a fixed tab strip
// behind the title bar; the Settings two-tab shell is the precedent. The graph
// is primary, so it is the default. Active tab persists across reloads via raw
// localStorage — the profiler already leans on it for the pin / report-rate /
// graph-height choices (@lib/local + url-state are for reactive session state;
// these are plain window prefs), so a fourth `profiler:*` key keeps that idiom.
const TAB_KEY = "profiler:tab";
type ProfilerTab = "graph" | "workloads" | "control" | "transport" | "system";
const TABS: { id: ProfilerTab; label: string }[] = [
  { id: "graph", label: "Graph" },
  { id: "workloads", label: "Workloads" },
  { id: "control", label: "Control" },
  { id: "transport", label: "Transport" },
  { id: "system", label: "System" },
];
function parseTab(raw: string | null): ProfilerTab {
  return TABS.some((t) => t.id === raw) ? (raw as ProfilerTab) : "graph";
}
const activeTab = ref<ProfilerTab>(parseTab(localStorage.getItem(TAB_KEY)));
const tabContent = ref<HTMLElement | null>(null);
watch(activeTab, (t) => {
  if (t === "system") void readExits();
  localStorage.setItem(TAB_KEY, t);
  // Reset scroll on switch so a tab never opens mid-scroll (Settings precedent).
  tabContent.value?.scrollTo({ top: 0 });
});
</script>

<template>
  <TitleBar
    title="FoveaCam Duo"
    :subtitle="subtitle"
    @height="(h) => (titleBarHeight = h)"
  >
    <!-- Snapshot controls live on the title bar (no separate in-body header).
         Icon-only buttons (FontAwesome,
         matching the recorder's title-bar chrome) sized for the ~40px bar;
         the export result (written path / failure) shows in the
         SnapshotOverlay popup, not inline. -->
    <div class="bar-actions">
      <select
        v-model.number="reportIntervalMs"
        class="report-rate"
        aria-label="Report rate"
        title="Report rate — how often perfSnapshot is polled; bounds how often edge stats (incl. max packet interval) are sampled"
      >
        <option v-for="o in REPORT_INTERVAL_OPTIONS" :key="o.ms" :value="o.ms">
          {{ o.label }}
        </option>
      </select>
      <button
        class="icon-btn pin"
        :class="{ active: pinned }"
        @click="togglePinned"
        :title="
          pinned
            ? 'Unpin — stop keeping this window on top'
            : 'Pin — keep this window on top'
        "
        :aria-label="pinned ? 'Unpin window' : 'Pin window on top'"
      >
        <Icon :icon="faThumbtack" />
      </button>
      <button
        class="icon-btn"
        @click="exportSnapshot"
        :disabled="exporting || sessionEnded"
        :title="
          sessionEnded
            ? 'Session ended — cannot capture a new snapshot (the orchestrator is gone)'
            : 'Write a perf snapshot JSON to disk'
        "
        aria-label="Export snapshot"
      >
        <Icon :icon="exporting ? faSpinner : faFileExport" :spin="exporting" />
      </button>
      <button
        class="icon-btn"
        @click="openSnapshotFolder"
        title="Reveal the perf-snapshots folder in Finder"
        aria-label="Open snapshots folder"
      >
        <Icon :icon="faFolderOpen" />
      </button>
    </div>
  </TitleBar>
  <div class="profiler" :style="{ top: titleBarHeight + 'px' }">
    <!-- Frozen session-end banner: layout-stable, always occupies
         the top of the body so the panels below never shift when it appears.
         Distinguishes a clean end from a crash off the typed down report. -->
    <div
      v-if="endState"
      class="session-banner"
      :class="{ crashed: endState.crashed }"
      role="status"
    >
      <span class="banner-title">{{ endState.title }}</span>
      <span class="banner-detail">{{ endState.detail }}</span>
    </div>

    <!-- Fixed tab strip behind the title bar (the Settings two-tab
         shell is the precedent) — never scrolls out of view, only .tab-content
         scrolls. The switch snaps (no transition, per the design language). -->
    <div class="tabs" role="tablist" aria-label="Profiler sections">
      <button
        v-for="t in TABS"
        :key="t.id"
        role="tab"
        :aria-selected="activeTab === t.id"
        class="tab"
        :class="{ active: activeTab === t.id }"
        @click="activeTab = t.id"
      >
        {{ t.label }}<span v-if="t.id === 'system' && exits?.unacked" class="badge" :title="unackedTitle">{{ exits.unacked }}</span>
      </button>
    </div>

    <div
      class="tab-content"
      :class="{ immersive: activeTab === 'graph' }"
      ref="tabContent"
    >
      <!-- ============ GRAPH (primary — gets the freed vertical space) ====== -->
      <section v-show="activeTab === 'graph'" class="graph-section">
        <div class="graph-host">
          <GraphPanel :topology="graphTopology" />
        </div>
      </section>

      <!-- ============ WORKLOADS ============ -->
      <section v-show="activeTab === 'workloads'">
        <h2>Workloads ({{ workloads.length }}) <span v-if="saturated" class="fault">{{ saturated }} saturated</span></h2>
        <WorkloadTable :rows="workloads" />
      </section>

      <section v-show="activeTab === 'workloads'">
        <h2>Event-loop lag</h2>
        <div class="row">
          <div class="stat">
            <label
              >Orchestrator (mean {{ fmt(sys.telemetry.loopLag.mean) }}ms / max
              {{ fmt(sys.telemetry.loopLag.max) }}ms)</label
            >
            <Sparkline :values="orchLoopLag" color="var(--accent-bright)" />
          </div>
          <div class="stat">
            <label
              >This window (mean {{ fmt(rendererLoopLag.stats.mean) }}ms / max
              {{ fmt(rendererLoopLag.stats.max) }}ms)</label
            >
            <Sparkline :values="rendLoopLag" color="#fa0" />
          </div>
        </div>
      </section>

      <!-- ============ CONTROL ============ -->
      <section v-show="activeTab === 'control'">
        <h2>Controller</h2>
        <div class="kv">
          <label>state</label>
          <span :class="controllerTone">{{ controllerState }}</span>
          <label>profile</label>
          <span class="profile"><ProfileMark :grant="grant" /></span>
          <label title="Why the mirror drivers were last disabled">last disarm</label>
          <span v-if="ctrl.telemetry.connected" class="muted" :title="disarmTooltip">{{ ctrl.telemetry.disarm }}</span>
          <span v-else>—</span>
          <label>firmware</label>
          <span>{{ ctrl.telemetry.firmware || "—" }}</span>
          <label>bias</label>
          <span>{{ ctrl.telemetry.connected ? `${fmt(ctrl.telemetry.bias)} V` : "—" }}</span>
        </div>
      </section>

      <section v-show="activeTab === 'control'">
        <h2>Motion</h2>
        <template v-if="motion">
          <table class="lanes">
            <thead>
              <tr>
                <th>lane</th>
                <th>state</th>
                <th title="Buffered motion ahead of the controller clock">depth</th>
                <th title="Lowest depth since the previous sample">min</th>
                <th title="How a scan's laps are sent">laps</th>
                <th title="Mirror limit that shortens, loosens or shrinks the scan">limit</th>
                <th>owner</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(lane, i) in motion.lanes" :key="i">
                <td class="mono">{{ i === 0 ? "L" : "R" }}</td>
                <td :class="LANE_TONE[lane.state]">{{ lane.state }}</td>
                <td class="num">{{ fmt(lane.depthUs / 1000) }} ms</td>
                <td class="num">{{ lane.minDepthUs === null ? "—" : `${fmt(lane.minDepthUs / 1000)} ms` }}</td>
                <td>{{ lane.laps ?? "—" }}</td>
                <td>{{ lane.limit ?? "—" }}</td>
                <td class="mono">{{ lane.owner ?? "—" }}</td>
              </tr>
            </tbody>
          </table>
          <div class="kv">
            <label>underruns</label>
            <span :class="{ warn: motion.underruns > 0 }">{{ motion.underruns }}</span>
            <label title="Triggers that fired whose exposure record never came; cancelled ones are not counted">unrecorded</label>
            <span :class="{ warn: motion.unrecorded > 0 }">{{ motion.unrecorded }}</span>
            <label title="Packets from the controller that failed their checksum, since the connection opened">corrupted</label>
            <span :class="{ warn: ctrl.telemetry.serialPressure.rxCorrupted > 0 }">{{ ctrl.telemetry.serialPressure.rxCorrupted }}</span>
            <label title="Controller state and fault messages dropped as older than one already taken, since the connection opened">stale pushes</label>
            <span :class="{ warn: ctrl.telemetry.serialPressure.stalePushes > 0 }">{{ ctrl.telemetry.serialPressure.stalePushes }}</span>
            <label>planner faults</label>
            <span :class="{ fault: motion.faults > 0 }">{{ motion.faults }}</span>
            <label>replans</label>
            <span>{{ motion.replans }}</span>
            <label title="Longest replan">planning max</label>
            <span>{{ fmt(motion.planningMaxUs, 0) }} µs</span>
            <label title="Replacement lead">lead</label>
            <span>{{ fmt(motion.leadUs / 1000) }} ms</span>
            <label title="Controller clock model">clock</label>
            <span :title="`${motion.clock.samples} samples`">
              {{ fmt(motion.clock.residualUs, 0) }} µs · {{ fmt(motion.clock.driftPpm) }} ppm
            </span>
            <label title="Maxima since the previous sample">controller</label>
            <span>
              <span title="Longest gap between two passes of the main loop"><i>loop</i> {{ motion.controller.maxLoopGapUs }}</span> ·
              <span title="Tick jitter"><i>jitter</i> {{ motion.controller.tickJitterUs }}</span> ·
              <span title="Latest DAC write past its time"><i>late</i> {{ motion.controller.maxLateWriteUs }} µs</span>
            </span>
            <label>calibration</label>
            <span class="mono">{{ motion.calibrationId || "—" }}</span>
          </div>
        </template>
        <div v-else class="dim">—</div>
        <div class="row">
          <div class="stat">
            <label>depth L / R (ms)</label>
            <Sparkline :values="depthL" :color="THEME.L" />
            <Sparkline :values="depthR" :color="THEME.R" />
          </div>
          <div class="stat">
            <label>clock residual (µs)</label>
            <Sparkline :values="clockResidual" color="var(--accent-bright)" />
          </div>
        </div>
      </section>

      <section v-show="activeTab === 'control'">
        <h2>Serial</h2>
        <div class="kv">
          <template v-for="row in serialRows" :key="row.label">
            <label :title="row.title">{{ row.label }}</label>
            <span :class="{ warn: row.warn }">{{ row.text }}</span>
          </template>
        </div>
      </section>

      <section v-show="activeTab === 'transport'">
        <h2>Per-topic channel rates</h2>
        <table>
          <thead>
            <tr>
              <th>topic</th>
              <th>sent (Hz)</th>
              <th>coalesced (%)</th>
              <th>bytes/s</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in rates" :key="r.topic">
              <td class="mono">{{ r.topic }}</td>
              <td>{{ fmt(r.hz) }}</td>
              <td>{{ fmt(r.coalescePct) }}</td>
              <td>{{ Math.round(r.bytesPerSec).toLocaleString() }}</td>
            </tr>
            <tr v-if="rates.length === 0">
              <td colspan="4" class="hint">No frame traffic observed yet.</td>
            </tr>
          </tbody>
        </table>
      </section>

      <section v-show="activeTab === 'transport'">
        <h2>Store-hub writes</h2>
        <div class="mono" v-if="snapshot">
          writes {{ snapshot.storeHub.writes }} · updates
          {{ snapshot.storeHub.updates }} · clears
          {{ snapshot.storeHub.clears }}
        </div>
      </section>

      <!-- ============ SYSTEM ============ -->
      <section v-show="activeTab === 'system' && clockRows.length > 0">
        <h2>Clocks</h2>
        <table>
          <thead>
            <tr>
              <th>clock</th>
              <th>method</th>
              <th>offset</th>
              <th>jitter</th>
              <th>n</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="c in clockRows" :key="c.id">
              <td class="mono">{{ c.id }}</td>
              <td>{{ c.method }}</td>
              <td class="mono">{{ c.offsetMs }} ms</td>
              <td class="mono" :class="{ saturated: c.jitterUs > 500 }">
                {{ c.jitterUs }} µs
              </td>
              <td>{{ c.samples }}</td>
            </tr>
          </tbody>
        </table>
      </section>

      <section v-if="exits && exitCounts" v-show="activeTab === 'system'">
        <h2 :title="exitsTooltip">
          Instance exits <span v-if="exits.setAside" class="warn">earlier counts unreadable</span>
        </h2>
        <table class="exits">
          <tbody>
            <tr :title="exitCounts.acked.title">
              <td><StateGlyph state="ok" :title="exitCounts.acked.title" /> acked</td>
              <td class="num">{{ exitCounts.acked.count }}</td>
              <td></td>
            </tr>
            <tr class="unacked" :class="{ fault: exitCounts.unacked > 0 }" :title="unackedTitle">
              <td><StateGlyph :state="exitCounts.unacked > 0 ? 'fault' : 'ok'" :title="unackedTitle" /> un-acked</td>
              <td class="num">{{ exitCounts.unacked }}</td>
              <td></td>
            </tr>
            <tr v-for="row in exitCounts.causes" :key="row.outcome" class="cause" :title="row.title">
              <td>{{ row.outcome }}</td>
              <td class="num">{{ row.count }}</td>
              <td class="mono fault">{{ row.failed }}</td>
            </tr>
          </tbody>
        </table>
      </section>

      <section v-show="activeTab === 'system'">
        <h2>Diagnostics timeline (spans)</h2>
        <table>
          <thead>
            <tr>
              <th>t</th>
              <th>span</th>
              <th>ms</th>
              <th>meta</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(s, i) in spans" :key="i">
              <td class="mono">{{ new Date(s.t).toLocaleTimeString() }}</td>
              <td class="mono">{{ s.name }}</td>
              <td>{{ fmt(s.ms, 2) }}</td>
              <td class="mono">{{ s.meta ? JSON.stringify(s.meta) : "" }}</td>
            </tr>
            <tr v-if="spans.length === 0">
              <td colspan="4" class="hint">
                No spans recorded yet this session.
              </td>
            </tr>
          </tbody>
        </table>
      </section>
    </div>
  </div>
</template>

<style scoped lang="scss">
// Snapshot controls in the title bar's actions slot (slot content compiles in
// this component's scope, so these stay scoped styles). Sized for the ~40px
// bar: compact padding, small monospace type matching the profiler body.
.bar-actions {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  min-width: 0; // let the path truncate instead of pushing the bar wider
  font-family: var(--font-mono);

  button,
  select {
    background: var(--bg-app);
    color: var(--text-strong);
    border: 1px solid var(--border);
    border-radius: 4px;
    padding: 0.15rem 0.5rem;
    font-size: 0.72rem;
    font-family: inherit;
    cursor: pointer;
    white-space: nowrap;
    &:hover {
      background: var(--bg-elevated);
    }
  }

  // Icon-only bar buttons (FontAwesome — no emoji-as-icon): square hit
  // target, meaning carried by the tooltip + aria-label.
  .icon-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 1.7rem;
    height: 1.5rem;
    padding: 0;
    font-size: 0.78rem;

    &:disabled {
      cursor: default;
      opacity: 0.6;
    }
  }

  .pin.active {
    background: #74b1be;
    color: #10161a;
    border-color: #74b1be;
    &:hover {
      background: #86bfca;
    }
  }
}

.profiler {
  position: fixed;
  left: 0;
  right: 0;
  bottom: 0;
  // Fixed tab strip + independently-scrolling content: the
  // profiler itself no longer scrolls — it is a flex column whose header
  // (banner + tab strip) stays put while only .tab-content scrolls.
  display: flex;
  flex-direction: column;
  overflow: hidden;
  /* profiler panel is intentionally darker than app chrome (its own sub-theme) */
  background: #0b0b0d;
  color: var(--text-strong);
  font-family: var(--font-mono);
  box-sizing: border-box;

  // Tab strip — mirrors the Settings shell (ConfigBody): a 2px transparent
  // bottom border on every tab so selecting only recolors it (no layout shift),
  // and the switch snaps (no transition) per the design language.
  .tabs {
    flex-shrink: 0;
    display: flex;
    gap: 0.4ch;
    padding: 0.5rem 1.5rem 0;
    border-bottom: 1px solid var(--bg-app);
  }

  .tab {
    font-family: inherit;
    font-size: 0.8rem;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--text-muted);
    background: none;
    border: none;
    border-bottom: 2px solid transparent;
    margin-bottom: -1px;
    padding: 0.4em 0.9em;
    cursor: pointer;
    outline: none;
    &:hover {
      color: var(--text-strong);
    }
    &:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
    }
    &.active {
      color: var(--text-strong);
      border-bottom-color: var(--accent-bright);
    }
  }

  .tab-content {
    flex: 1;
    min-height: 0;
    overflow: auto;
    padding: 1rem 1.5rem 3rem;

    // Graph tab: the graph fills the tab container and never scrolls;
    // every OTHER tab keeps its normal vertical scroll.
    &.immersive {
      overflow: hidden;
      display: flex;
      flex-direction: column;
      padding: 0;
    }
  }

  // The graph section fills the tab (the graph is primary and gets the freed
  // vertical space); the SVG node graph auto-scales with the profiler window
  // (no in-panel resize handle).
  .graph-section {
    margin-bottom: 0;
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;

    // The heading + hint stay their natural size; the graph host takes the rest.
    .graph-host {
      flex: 1;
      min-height: 0;
    }
  }

  section {
    margin-bottom: 1.5rem;
    h2 {
      font-size: 0.85rem;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--text-muted);
      margin: 0 0 0.5rem;
      border-bottom: 1px solid var(--bg-app);
      padding-bottom: 0.25rem;
    }
  }

  .row {
    display: flex;
    flex-wrap: wrap;
    gap: 1rem;
  }

  .stat {
    label {
      display: block;
      font-size: 0.75rem;
      color: var(--text-muted);
      margin-bottom: 0.25rem;
    }
  }

  .mono {
    font-family: inherit;
    font-size: 0.85rem;
  }

  .dim {
    color: var(--text-disabled);
  }
  .muted, .kv i {
    color: var(--text-muted);
    font-style: normal;
  }
  .ok {
    color: var(--ok);
  }
  .warn {
    color: var(--warn);
  }
  .fault {
    color: var(--danger-text);
  }

  .badge {
    display: inline-block;
    margin-inline-start: 0.6ch;
    padding: 0 0.5ch;
    border-radius: 3px;
    background: var(--danger);
    color: white;
    font-weight: 700;
  }
  table.exits {
    width: auto;
    td { padding-inline-end: 2ch; }
    td:first-child > .state-glyph { vertical-align: -2px; margin-inline-end: 0.6ch; }
    .cause td { color: var(--text-muted); }
    .cause td:first-child { padding-inline-start: calc(14px + 3ch); }
    .cause td.fault { color: var(--danger-text); }
  }

  .profile {
    display: inline-flex;
    align-items: center;
  }

  .kv {
    display: grid;
    grid-template-columns: max-content 1fr;
    gap: 0.15rem 0.75rem;
    font-size: 0.8rem;
    font-variant-numeric: tabular-nums;
    margin-bottom: 0.5rem;
    label {
      color: var(--text-muted);
    }
  }

  table.lanes {
    margin-bottom: 0.5rem;
    td.num {
      font-variant-numeric: tabular-nums;
    }
  }

  .hint {
    color: var(--text-disabled);
    font-style: italic;
    font-size: 0.8rem;
  }

  // Frozen session-end banner. Layout-stable: reserves its own strip
  // at the top of the body so nothing below jumps when it appears. Clean/killed
  // end = neutral amber notice; a crash = the shared danger identity (tokens).
  .session-banner {
    // Fixed header element (above the tab strip): its own margins now that
    // .profiler carries no padding, so it stays inset from the window edges and
    // is visible on every tab (a frozen session must never be tab-hidden).
    flex-shrink: 0;
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
    margin: 0.85rem 1.5rem 0.35rem;
    padding: 0.6rem 0.85rem;
    border-radius: 6px;
    border: 1px solid var(--border-strong);
    border-left: 3px solid var(--warn);
    background: var(--bg-panel-alt);

    .banner-title {
      font-size: 0.85rem;
      font-weight: 700;
      letter-spacing: 0.03em;
      text-transform: uppercase;
      color: var(--warn);
    }
    .banner-detail {
      font-size: 0.8rem;
      color: var(--text-muted);
    }

    &.crashed {
      border-color: var(--danger-strong);
      border-left-color: var(--danger-strong);
      background: var(--danger-bg);
      .banner-title {
        color: var(--danger-text);
      }
      .banner-detail {
        color: var(--danger-text);
      }
    }
  }

  table {
    width: 100%;
    border-collapse: collapse;
    font-size: 0.8rem;
    th,
    td {
      text-align: left;
      padding: 0.2rem 0.6rem 0.2rem 0;
      border-bottom: 1px solid var(--bg-panel-alt);
    }
    th {
      color: var(--text-muted);
      font-weight: 500;
    }
  }
}
</style>
