<!-- ---------------------------------------------------------
 * Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
 * This source code is licensed under the MIT license.
 * You may find the full license in project root directory.
 --------------------------------------------------------- -->

<!-- The profiler window — read-only over existing telemetry: it
     observes the sessions, so opening it never starts actuation loops or camera taps.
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
import { backlogWatch } from "@lib/serial-backlog";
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
import { nodeName, stateOf, workloadRows, type WorkloadRow } from "./workload-view";
import WorkloadTable from "./WorkloadTable.vue";
import StateGlyph from "../components/StateGlyph.vue";
import type { InstanceExits } from "@lib/orchestrator/instance-exits";
import { exitGroups, newExits } from "./exit-view";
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
import TitleBarButton from "../components/TitleBarButton.vue";
import UiSelect from "../ui/UiSelect.vue";
import UiTabs from "../ui/UiTabs.vue";
import "../ui/native-controls.css";
import TitleBar from "../components/TitleBar.vue";
import { overlay } from "../components/overlay";
import SnapshotOverlay, { snapshotResult } from "./SnapshotOverlay.vue";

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
const ctrl = useSession(controller, "controller");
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

const behind = ref(false), watchBacklog = backlogWatch();

/** The controller's link; "—" for what nothing measured. */
const serialRows = computed(() => {
  const { connected, serialRate, serialPressure: { outqSupported, outqBytes, outqHighWater, txSoftFail, ackRttMs } } = ctrl.telemetry;
  const rate = (bytes: number, packets: number) => connected ? `${Math.round(bytes).toLocaleString()} B/s · ${fmt(packets)} pkt/s` : "—";
  return [
    { label: "tx", text: rate(serialRate.txBytesPerSec, serialRate.txPacketsPerSec) },
    { label: "rx", text: rate(serialRate.rxBytesPerSec, serialRate.rxPacketsPerSec) },
    { label: "outq", title: "Output queue (high water)", text: connected && outqSupported ? `${outqBytes} B (${outqHighWater} B)` : "—" },
    { label: "soft-fail", title: "Writes the port took only in part, since the connection opened; the rest followed in order · amber: over 4 KiB waits", text: connected ? `${txSoftFail}` : "—", warn: behind.value },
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
// older orchestrator / graph builder not injected. It observes
// discovery state only, no pipe connects (fallback input).
const pipesSession = useSession(pipes, "pipes");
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
  behind.value = watchBacklog(ctrl.telemetry.connected ? ctrl.telemetry.serialPressure.txQueuedBytes : null);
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

const clockTime = (at: number) => new Date(at).toLocaleTimeString("en-GB", { hourCycle: "h23" });

function fmt(v: number, digits = 1): string {
  return Number.isFinite(v) ? v.toFixed(digits) : "-";
}

const exits = ref<InstanceExits | null>(null);
const SEEN_KEY = "profiler:exits-seen";
const seenExits = ref(Number(localStorage.getItem(SEEN_KEY) ?? 0));
function seeExits(count: number): void {
  seenExits.value = count;
  localStorage.setItem(SEEN_KEY, String(count));
}
const freshExits = computed(() => exits.value ? newExits(exits.value.unacked, seenExits.value) : 0);
async function readExits(): Promise<void> {
  try {
    exits.value = await window.foveaBridge.getInstanceExits();
    if (activeTab.value === "log") seeExits(exits.value.unacked);
  } catch (e) {
    console.error(e);
  }
}
onMounted(readExits);
watch(sessionEnded, readExits);
const exitCounts = computed(() => exits.value && exitGroups(exits.value));
const unackedTitle = "Apps, over all sessions, that ended without confirming that the mirrors were switched off and the cameras closed";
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
type ProfilerTab = "graph" | "pipeline" | "rig" | "log";
const TABS: { value: ProfilerTab; label: string }[] = [
  { value: "graph", label: "Graph" },
  { value: "pipeline", label: "Pipeline" },
  { value: "rig", label: "Rig" },
  { value: "log", label: "Log" },
];
function parseTab(raw: string | null): ProfilerTab {
  return TABS.some((t) => t.value === raw) ? (raw as ProfilerTab) : "graph";
}
const activeTab = ref<ProfilerTab>(parseTab(localStorage.getItem(TAB_KEY)));
const tabContent = ref<HTMLElement | null>(null);
/** A wide window has the pipeline and the rig side by side under one tab. */
const wideQuery = window.matchMedia("(width >= 1100px)");
const wide = ref(wideQuery.matches);
const readWide = () => { wide.value = wideQuery.matches; };
wideQuery.addEventListener("change", readWide);
onUnmounted(() => wideQuery.removeEventListener("change", readWide));
/** And the graph beside them, where that leaves it a third of the page. */
const allQuery = window.matchMedia("(width >= 1800px)");
const all = ref(allQuery.matches);
const readAll = () => { all.value = allQuery.matches; };
allQuery.addEventListener("change", readAll);
onUnmounted(() => allQuery.removeEventListener("change", readAll));
const tabs = computed(() => all.value ? [{ value: "graph" as const, label: "Graph + Pipeline + Rig" }, TABS[3]!] : wide.value ? TABS.filter(({ value }) => value !== "rig").map((tab) => tab.value === "pipeline" ? { ...tab, label: "Pipeline + Rig" } : tab) : TABS);
const shownTab = computed({ get: () => all.value && activeTab.value !== "log" ? "graph" : wide.value && activeTab.value === "rig" ? "pipeline" : activeTab.value, set: (tab) => { activeTab.value = tab; } });
/** The laid-out graph and the room of a tab, px. */
const graphSize = ref({ w: 0, h: 0 }), page = ref({ w: 0, h: 0 });
watch(tabContent, (element, _, onCleanup) => {
  if (!element) return;
  const observer = new ResizeObserver(() => { page.value = { w: element.offsetWidth, h: element.offsetHeight }; });
  observer.observe(element);
  onCleanup(() => observer.disconnect());
}, { flush: "post" });
/** A graph that fits in under a third of the page leaves the rest to the pipeline's tables; its height then, or none.
 *  A wide window has them under the next tab, whole; a low one would scroll. */
const smallGraph = computed(() => {
  const { w, h } = graphSize.value, { w: across, h: down } = page.value;
  if (wide.value || down < 640) return null;
  return w && down && w <= across && w * h < across * down / 3 && h < down / 2 ? h + 2 * 24 : null;
});
const besideGraph = computed(() => shownTab.value === "graph" && smallGraph.value !== null);
const shows = (part: "pipeline" | "rig") => all.value && shownTab.value === "graph" || part === "pipeline" && besideGraph.value || activeTab.value === part || wide.value && shownTab.value === "pipeline";
/** Until a tab is chosen, a window whose first sample has no graph opens on the tables. */
let chosen = false;
/** That opening is no choice, so it is not kept for the next window. */
let opening = false;
const opened = watch(graphTopology, (topology) => {
  if (!topology) return;
  opened.stop();
  if (!chosen && activeTab.value === "graph" && !topology.nodes.length) {
    opening = true;
    activeTab.value = workloads.value.length ? "pipeline" : "log";
  }
});
watch(activeTab, (t) => {
  if (t === "log") void readExits();
  if (opening) { opening = false; return; }
  chosen = true;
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
         matching the recorder's title-bar chrome) sized for the bar;
         the export result (written path / failure) shows in the
         SnapshotOverlay popup, not inline. -->
    <div class="bar-actions ui-controls native-controls">
      <UiSelect v-model="reportIntervalMs" label="Report rate" :options="REPORT_INTERVAL_OPTIONS.map(({ ms, label }) => ({ value: ms, label }))"
        title="Refresh interval · the longest gap between packets is taken over it" />
      <TitleBarButton icon="pin" :state="pinned ? 'active' : 'idle'" :title="pinned ? 'Stop keeping this window on top' : 'Keep this window on top'" @click="togglePinned" />
      <TitleBarButton icon="file-export" :state="exporting ? 'pending' : 'idle'" title="Save a snapshot of the numbers as JSON"
        :disabled-reason="sessionEnded ? 'session ended, the orchestrator is gone' : ''" @click="exporting || exportSnapshot()" />
      <TitleBarButton icon="folder" title="Reveal the snapshots in Finder" @click="openSnapshotFolder" />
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

    <UiTabs v-slot="{ value }" v-model="shownTab" label="Profiler sections" :options="tabs">
      <span v-if="value === 'log' && freshExits" class="badge" :title="`${unackedTitle}\nSince the Log was last opened`">{{ freshExits }}</span>
    </UiTabs>

    <div
      class="tab-content"
      :class="{ immersive: shownTab === 'graph' && !besideGraph && !all, both: wide && (all || shownTab !== 'graph'), all: all && shownTab === 'graph' }"
      ref="tabContent"
    >
      <!-- ============ GRAPH (primary — gets the freed vertical space) ====== -->
      <section v-show="shownTab === 'graph'" class="graph-section">
        <div class="graph-host" :style="besideGraph && { flex: 'none', blockSize: `${smallGraph}px` }">
          <GraphPanel :topology="graphTopology" @size="graphSize = $event" />
        </div>
      </section>

      <!-- ============ PIPELINE ============ -->
      <div v-show="shows('pipeline')" class="stack">
        <section>
          <h2 class="text-heading">Workloads ({{ workloads.length }}) <span v-if="saturated" class="fault">{{ saturated }} saturated</span></h2>
          <WorkloadTable :rows="workloads" :roles="graphTopology?.roles" />
        </section>
        <section class="plots" aria-label="Event-loop lag">
          <Sparkline label="Loop lag, orchestrator" title="Event-loop lag of the orchestrator, last minute" :lines="[{ values: orchLoopLag, color: 'var(--accent-bright)' }]">
            mean {{ fmt(sys.telemetry.loopLag.mean) }} · max {{ fmt(sys.telemetry.loopLag.max) }} ms
          </Sparkline>
          <Sparkline label="this window" title="Event-loop lag of this window, last minute" :lines="[{ values: rendLoopLag, color: '#fa0' }]">
            mean {{ fmt(rendererLoopLag.stats.mean) }} · max {{ fmt(rendererLoopLag.stats.max) }} ms
          </Sparkline>
        </section>
        <section>
          <h2 class="text-heading">Per-topic channel rates</h2>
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
        <section v-if="snapshot" class="line">
          <h2 class="text-heading">Store-hub writes</h2>
          <span>writes {{ snapshot.storeHub.writes }} · updates {{ snapshot.storeHub.updates }} · clears {{ snapshot.storeHub.clears }}</span>
        </section>
      </div>

      <!-- ============ RIG ============ -->
      <div v-show="shows('rig')" class="stack rig">
        <div class="columns">
          <div class="stack">
            <section>
              <h2 class="text-heading">Controller</h2>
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
            <section>
              <h2 class="text-heading">Serial</h2>
              <div class="kv">
                <template v-for="row in serialRows" :key="row.label">
                  <label :title="row.title">{{ row.label }}</label>
                  <span :class="{ warn: row.warn }">{{ row.text }}</span>
                </template>
              </div>
            </section>
          </div>
          <section>
            <h2 class="text-heading">Motion</h2>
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
              <div class="kv pairs">
                <label title="Times the controller ran out of motion">underruns</label>
                <span :class="{ warn: motion.underruns > 0 }">{{ motion.underruns }}</span>
                <label title="Triggers that fired whose exposure record never came; cancelled ones are not counted">unrecorded</label>
                <span :class="{ warn: motion.unrecorded > 0 }">{{ motion.unrecorded }}</span>
                <label title="Packets from the controller that failed their checksum, since the connection opened">corrupted</label>
                <span :class="{ warn: ctrl.telemetry.serialPressure.rxCorrupted > 0 }">{{ ctrl.telemetry.serialPressure.rxCorrupted }}</span>
                <label title="Controller state and fault messages dropped as older than one already taken, since the connection opened">stale pushes</label>
                <span :class="{ warn: ctrl.telemetry.serialPressure.stalePushes > 0 }">{{ ctrl.telemetry.serialPressure.stalePushes }}</span>
                <label title="Plans the planner refused">planner faults</label>
                <span :class="{ fault: motion.faults > 0 }">{{ motion.faults }}</span>
                <label title="Motion planned again before it ended">replans</label>
                <span>{{ motion.replans }}</span>
                <label title="Longest replan">planning max</label>
                <span>{{ fmt(motion.planningMaxUs, 0) }} µs</span>
                <label title="Replacement lead">lead</label>
                <span>{{ fmt(motion.leadUs / 1000) }} ms</span>
              </div>
              <div class="kv">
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
          </section>
        </div>
        <section class="plots">
          <Sparkline label="Depth" title="Buffered motion ahead of the controller clock, last minute" :lines="[{ values: depthL, color: THEME.L }, { values: depthR, color: THEME.R }]">
            <template v-if="motion">L {{ fmt(motion.lanes[0].depthUs / 1000) }} · R {{ fmt(motion.lanes[1].depthUs / 1000) }} ms</template>
          </Sparkline>
          <Sparkline label="Clock residual" title="Error of the controller clock model, last minute" :lines="[{ values: clockResidual, color: 'var(--accent-bright)' }]">
            <template v-if="motion">{{ fmt(motion.clock.residualUs, 0) }} µs</template>
          </Sparkline>
        </section>
        <section v-if="clockRows.length > 0">
          <h2 class="text-heading">Clocks</h2>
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
                <td class="mono" :title="c.id">{{ nodeName(c.id, graphTopology?.roles) }}</td>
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
      </div>

      <!-- ============ LOG ============ -->
      <div v-show="activeTab === 'log'" class="stack">
        <section v-if="exits && exitCounts" class="line">
          <h2 class="text-heading" :title="exitsTooltip">Instance exits <span v-if="exits.setAside" class="warn">earlier counts unreadable</span></h2>
          <span :title="exitCounts.acked.title"><StateGlyph state="ok" :title="exitCounts.acked.title" /> acked {{ exitCounts.acked.count }}</span>
          <span :class="{ fault: exitCounts.unacked > 0 }" :title="unackedTitle"><StateGlyph :state="exitCounts.unacked > 0 ? 'fault' : 'ok'" :title="unackedTitle" /> un-acked {{ exitCounts.unacked }}</span>
          <span v-for="row in exitCounts.causes" :key="row.outcome" class="muted" :title="row.title">{{ row.outcome }} {{ row.count }} <span class="fault">{{ row.failed }}</span></span>
        </section>
        <section>
          <h2 class="text-heading">Diagnostics timeline (spans)</h2>
          <table class="spans">
            <thead><tr><th>t</th><th>span</th><th class="num">ms</th><th>meta</th></tr></thead>
            <tbody>
              <tr v-for="(s, i) in spans" :key="i">
                <td>{{ clockTime(s.t) }}</td>
                <td :title="s.name">{{ s.name }}</td>
                <td class="num">{{ fmt(s.ms, 2) }}</td>
                <td :title="s.meta ? JSON.stringify(s.meta) : undefined">{{ s.meta ? JSON.stringify(s.meta) : "" }}</td>
              </tr>
              <tr v-if="spans.length === 0"><td colspan="4" class="hint">No spans recorded yet this session.</td></tr>
            </tbody>
          </table>
        </section>
      </div>
    </div>
  </div>
</template>

<style scoped lang="scss">
// Snapshot controls in the title bar's actions slot (slot content compiles in
// this component's scope, so these stay scoped styles). Sized for the
// bar: compact padding, small monospace type matching the profiler body.
.bar-actions {
  display: flex;
  align-items: center;
  gap: var(--sp-6);
  min-width: 0; // let the path truncate instead of pushing the bar wider
  font-family: var(--font-mono);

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
  background: var(--bg-app);
  color: var(--text-strong);
  font-family: var(--font-mono);
  box-sizing: border-box;

  .tab-content {
    flex: 1;
    min-height: 0;
    overflow: auto;
    padding: var(--sp-8);
    // The pipeline's table needs the most.
    &.both { display: grid; grid-template-columns: minmax(0, 11fr) minmax(0, 6fr); column-gap: var(--sp-12); align-items: start; }
    @media (width >= 1280px) { &.both { grid-template-columns: 122ch minmax(0, var(--w-table-max)); } }
    // Three columns, each as high as the page.
    &.both.all {
      grid-template: 100% / minmax(0, 1fr) 122ch minmax(0, calc(var(--w-slider) + var(--w-slider)));
      align-items: stretch;
      > .stack { min-block-size: 0; overflow-y: auto; }
      .graph-section { margin: 0; }
    }
    &.both > .stack:not(.rig):last-child { grid-column: 1 / -1; }

    // Graph tab: the graph fills the tab container and never scrolls;
    // every OTHER tab keeps its normal vertical scroll.
    &.immersive {
      .graph-section { margin-bottom: 0; }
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
    margin-bottom: var(--sp-8);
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

  .stack { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--sp-8); align-content: start; }
  .rig { container-type: inline-size; }
  .columns { display: grid; gap: var(--sp-8); }
  @container (width >= 625px) { .columns { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
  .plots { max-inline-size: var(--w-table-max); display: grid; grid: auto / auto-flow minmax(0, 1fr); gap: var(--sp-8); }
  .line {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    column-gap: var(--sp-12);
    font-size: var(--fs-label);
    font-variant-numeric: tabular-nums;
    line-height: var(--h-caption);
    h2 { margin: 0; }
    .state-glyph { vertical-align: -2px; }
  }

  section {
    min-width: 0;
    h2 {
      margin-block-end: var(--sp-4);
      line-height: var(--h-caption);
    }
  }

  .mono {
    font-family: inherit;
    font-size: var(--fs-label);
  }

  .dim {
    color: var(--text-faint);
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
    margin-inline-start: var(--sp-4);
    padding: 0 var(--sp-4);
    border-radius: var(--radius);
    background: var(--danger);
    color: white;
    font-weight: var(--fw-strong);
  }
  .profile {
    display: inline-flex;
    align-items: center;
  }

  .kv {
    display: grid;
    grid-template-columns: max-content minmax(0, 1fr);
    grid-auto-rows: minmax(var(--h-row), auto);
    align-items: center;
    column-gap: var(--sp-8);
    color: var(--text);
    font-variant-numeric: tabular-nums;
    &.pairs { grid-template-columns: repeat(2, max-content minmax(0, 1fr)); }
    label {
      color: var(--text-muted);
      font-size: var(--fs-label);
    }
  }

  table.lanes {
    margin-bottom: var(--sp-6);
    td.num {
      font-variant-numeric: tabular-nums;
    }
  }

  // Its last column is text, which takes what there is.
  table.spans {
    max-inline-size: none;
    table-layout: fixed;
    font-variant-numeric: tabular-nums;
    th:nth-child(1) { inline-size: 11ch; }
    th:nth-child(2) { inline-size: 30ch; @media (width >= 1100px) { inline-size: 60ch; } }
    th:nth-child(3) { inline-size: 10ch; }
    .num { text-align: end; }
    td { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  }

  .hint {
    color: var(--text-faint);
    font-style: italic;
    font-size: var(--fs-label);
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
    gap: var(--sp-2);
    margin: var(--sp-8) var(--sp-8) 0;
    padding: var(--sp-8);
    border-radius: var(--radius);
    border: 1px solid var(--border);
    border-left: 3px solid var(--warn);
    background: var(--bg-panel-alt);

    .banner-title {
      font-size: var(--fs-label);
      font-weight: var(--fw-strong);
      color: var(--warn);
    }
    .banner-detail {
      font-size: var(--fs-label);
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
    max-inline-size: var(--w-table-max);
    border-collapse: collapse;
    font-size: var(--fs-label);
    th,
    td {
      text-align: left;
      block-size: var(--h-row);
      padding: 0 var(--sp-8) 0 0;
      border-bottom: 1px solid var(--border);
    }
    th {
      color: var(--text-muted);
      font-weight: var(--fw-text);
    }
  }
}
</style>
