<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, shallowRef, watch } from "vue";
import { DEFAULT_TELEMETRY_CONFIG, type TelemetryEntry, type TelemetryEvent, type TelemetryJson, type TelemetryPeer, type TelemetryServerConfig, type TelemetrySnapshot } from "@lib/telemetry/types";
import { telemetrySettingsPatch } from "@lib/telemetry/settings";
import type { TelemetryHistorySummary } from "../../electron/bridge";
import TitleBar from "../components/TitleBar.vue";
import UiButton from "../ui/UiButton.vue";
import UiIcon from "../ui/UiIcon.vue";
import UiNumberField from "../ui/UiNumberField.vue";
import UiSegmented from "../ui/UiSegmented.vue";
import UiToggle from "../ui/UiToggle.vue";
import TelemetryEntryDetails from "./TelemetryEntryDetails.vue";
import "../ui/native-controls.css";

const bridge = window.foveaBridge;
const titleBarHeight = ref(0);
const snapshot = shallowRef<TelemetrySnapshot>();
const status = computed(() => snapshot.value?.status);
const isListening = computed(() => status.value?.state === "listening");
const listenerAddresses = computed(() => {
  const active = status.value;
  if (!active || active.port === null) return [];
  const addresses = active.config.lan ? active.addresses.filter(ip => ip !== "127.0.0.1") : [];
  return [...addresses, "127.0.0.1"].map(ip => ip + ":" + active.port);
});
const listenerAddress = computed(() => listenerAddresses.value[0] ?? "");
const pollError = ref("");
let unmounted = false;
let pollTimer: ReturnType<typeof setTimeout> | undefined;
let snapshotRequest = 0;

async function refreshSnapshot() {
  const request = ++snapshotRequest;
  try {
    const update = await bridge.getTelemetrySnapshot();
    if (!unmounted && request === snapshotRequest) {
      snapshot.value = update;
      pollError.value = "";
    }
  } catch (error) {
    if (!unmounted && request === snapshotRequest) pollError.value = message(error);
  }
}

async function poll(first = false) {
  if (first || document.visibilityState !== "hidden") await refreshSnapshot();
  if (!unmounted) pollTimer = setTimeout(() => void poll(), 500);
}
onMounted(() => void poll(true));
onUnmounted(() => {
  unmounted = true;
  clearTimeout(pollTimer);
});

const clock = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit", minute: "2-digit", second: "2-digit", fractionalSecondDigits: 3, hourCycle: "h23",
});
const clientClock = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const time = (timestamp: number) => clock.format(timestamp);
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const directions = { rx: "Rx", tx: "Tx", system: "System" };

const pairing = computed(() => snapshot.value?.pairing);
const pendingCount = computed(() => pairing.value?.pending.length ?? 0);
const viewOptions = computed(() => [
  { value: "traffic", label: "Traffic" },
  { value: "topics", label: "Topics" },
  { value: "connections", label: "Connections" },
  { value: "clients", label: pendingCount.value ? `Clients (${pendingCount.value})` : "Clients" },
] as const);
const directionOptions = [
  { value: "all", label: "All" },
  { value: "rx", label: "Rx" },
  { value: "tx", label: "Tx" },
] as const;
const topicModes = [
  { value: "latest", label: "Latest" },
  { value: "history", label: "History" },
] as const;
const view = ref<(typeof viewOptions.value)[number]["value"] | null>("traffic");
const direction = ref<(typeof directionOptions)[number]["value"] | null>("all");
const topicMode = ref<(typeof topicModes)[number]["value"] | null>("latest");
const inspector = ref(true);
const detailsPane = ref<HTMLElement>();
function showDetails() {
  inspector.value = true;
  if (detailsPane.value) detailsPane.value.scrollTop = 0;
}
const search = ref("");
const searchTerm = computed(() => search.value.trim().toLowerCase());
const matches = (...fields: (string | undefined | null)[]) =>
  searchTerm.value === "" || fields.some(field => field?.toLowerCase().includes(searchTerm.value));

const pendingClients = computed(() => (pairing.value?.pending ?? [])
  .filter(client => matches(client.name, client.fingerprint, client.address, client.origin)));
const pairedClients = computed(() => (pairing.value?.clients ?? [])
  .filter(client => matches(client.name, client.id, client.fingerprint)));
const clientActions = {
  approve: bridge.approveTelemetryPairing,
  deny: bridge.denyTelemetryPairing,
  revoke: bridge.revokeTelemetryClient,
};
const clientAction = shallowRef<{ id: string; kind: keyof typeof clientActions }>();
const clientError = ref("");

function pendingAction(id: string, kind: keyof typeof clientActions) {
  return clientAction.value?.id === id && clientAction.value.kind === kind;
}

async function actOnClient(id: string, kind: keyof typeof clientActions) {
  if (clientAction.value) return;
  clientAction.value = { id, kind };
  clientError.value = "";
  try {
    await clientActions[kind](id);
    await refreshSnapshot();
  } catch (error) {
    clientError.value = message(error);
  } finally {
    clientAction.value = undefined;
  }
}

const heldTraffic = shallowRef<TelemetryEvent[] | null>(null);
const traffic = computed(() => [...(heldTraffic.value ?? snapshot.value?.events ?? [])]
  .filter(event => (direction.value === "all" || event.direction === direction.value) &&
    matches(event.op, event.topic, event.peer, event.connectionId, event.origin, event.transport, event.detail, event.clientId, event.clientName))
  .sort((a, b) => b.seq - a.seq));
function toggleTraffic() {
  heldTraffic.value = heldTraffic.value ? null : snapshot.value?.events ?? [];
}
const topics = computed(() => (snapshot.value?.topics ?? []).filter(topic => matches(topic.topic)));
const peers = computed(() => (snapshot.value?.peers ?? [])
  .filter(peer => matches(peer.address, peer.id, peer.topic, peer.origin, peer.clientId, peer.clientName)));

const selectedEvent = shallowRef<TelemetryEvent>();
const eventEntry = shallowRef<TelemetryEntry | null>();
const eventData = shallowRef<TelemetryJson>();
const eventDetailError = ref("");
let eventRequest = 0;
async function inspectEvent(event: TelemetryEvent) {
  showDetails();
  selectedEvent.value = event;
  eventEntry.value = undefined;
  eventData.value = undefined;
  eventDetailError.value = "";
  const request = ++eventRequest;
  const [entry, data] = await Promise.allSettled([
    event.topic && event.entrySeq !== undefined ? bridge.getTelemetryEntry(event.topic, event.entrySeq) : undefined,
    event.hasData ? bridge.getTelemetryEventData(event.seq) : undefined,
  ]);
  if (request !== eventRequest) return;
  if (entry.status === "fulfilled") eventEntry.value = entry.value;
  else eventDetailError.value = message(entry.reason);
  if (data.status === "fulfilled") eventData.value = data.value;
  else eventDetailError.value = message(data.reason);
}

const selectedPeer = shallowRef<TelemetryPeer>();
const selectedPeerIsActive = computed(() =>
  snapshot.value?.peers.find(peer => peer.id === selectedPeer.value?.id));
const inspectedPeer = computed(() => selectedPeerIsActive.value ?? selectedPeer.value);
const selectedPeerStatus = computed(() => {
  const peer = selectedPeerIsActive.value;
  if (!peer) return "Closed";
  if (peer.authenticated) return "Paired";
  return peer.authenticationRequired ? "Awaiting authentication" : "Trusted LAN";
});
function inspectPeer(peer: TelemetryPeer) {
  selectedPeer.value = peer;
  showDetails();
}

const selectedTopic = ref<string>();
const topicSummary = computed(() => snapshot.value?.topics.find(topic => topic.topic === selectedTopic.value));
const history = shallowRef<TelemetryHistorySummary>();
const historyCursor = ref<number | null>(null);
const historyError = ref("");
const topicEntry = shallowRef<TelemetryEntry | null>();
const topicEntryError = ref("");
const selectedHistorySeq = ref<number>();
let topicRequest = 0;
let historyRequest = 0;

function inspectTopic(topic: string) {
  showDetails();
  if (selectedTopic.value === topic) return;
  selectedTopic.value = topic;
  historyCursor.value = null;
  selectedHistorySeq.value = undefined;
  history.value = undefined;
  topicEntry.value = undefined;
}

async function inspectTopicEntry(topic: string, seq?: number) {
  const request = ++topicRequest;
  topicEntryError.value = "";
  if (seq !== selectedHistorySeq.value) topicEntry.value = undefined;
  selectedHistorySeq.value = seq;
  try {
    const entry = await bridge.getTelemetryEntry(topic, seq);
    if (request === topicRequest) topicEntry.value = entry;
  } catch (error) {
    if (request === topicRequest) topicEntryError.value = message(error);
  }
}

async function readHistory(topic: string, cursor: number | null) {
  const request = ++historyRequest;
  historyError.value = "";
  try {
    const page = await bridge.getTelemetryHistory(topic, cursor);
    if (request === historyRequest) history.value = page;
  } catch (error) {
    if (request === historyRequest) historyError.value = message(error);
  }
}

watch([view, inspector, selectedTopic, topicMode, historyCursor, () => topicSummary.value?.latestSeq, () => topicSummary.value?.oldestSeq],
  ([activeView, isOpen, topic, mode, cursor], previous) => {
    if (activeView !== "topics" || !isOpen || !topic) return;
    const [previousView, wasOpen, previousTopic, previousMode, previousCursor] = previous;
    const changedView = activeView !== previousView || isOpen !== wasOpen || topic !== previousTopic || mode !== previousMode;
    if (changedView) {
      ++topicRequest;
      ++historyRequest;
      topicEntry.value = undefined;
      topicEntryError.value = "";
      selectedHistorySeq.value = undefined;
    }
    if (mode === "latest") void inspectTopicEntry(topic);
    if (mode === "history" && (cursor === null || changedView || cursor !== previousCursor)) {
      if (cursor !== previousCursor) history.value = undefined;
      void readHistory(topic, cursor);
    }
  });

const settingsOpen = ref(false);
const settingsForm = ref<HTMLFormElement>();
const settingsButton = ref<InstanceType<typeof UiButton>>();
const port = ref(DEFAULT_TELEMETRY_CONFIG.port);
const lan = ref(DEFAULT_TELEMETRY_CONFIG.lan);
const trustLan = ref(DEFAULT_TELEMETRY_CONFIG.trustLan);
const isApplying = ref(false);
const settingsError = ref("");
const copyState = ref<"ready" | "copied">("ready");
const connectionError = ref("");
const settingsDraft = computed<TelemetryServerConfig>(() => ({
  port: port.value,
  lan: lan.value,
  trustLan: trustLan.value,
}));
const settingsPatch = computed(() => telemetrySettingsPatch(status.value?.config ?? DEFAULT_TELEMETRY_CONFIG, settingsDraft.value));
const settingsChanged = computed(() => Object.keys(settingsPatch.value).length > 0);
const listenerChanged = computed(() => isListening.value &&
  (port.value !== status.value?.config.port || lan.value !== status.value?.config.lan));

function toggleSettings(event?: Event) {
  if (event?.defaultPrevented) return;
  if (isApplying.value) return;
  if (!settingsOpen.value) {
    const config = status.value?.config ?? DEFAULT_TELEMETRY_CONFIG;
    port.value = config.port;
    lan.value = config.lan;
    trustLan.value = config.trustLan;
    settingsError.value = "";
  }
  settingsOpen.value = !settingsOpen.value;
  if (!settingsOpen.value) void nextTick(() => settingsButton.value?.$el.focus());
}

async function applySettings() {
  if (isApplying.value || (!settingsChanged.value && isListening.value)) return;
  const invalidField = settingsForm.value?.querySelector<HTMLElement>('[aria-invalid="true"]');
  if (invalidField) {
    invalidField.focus();
    return;
  }
  isApplying.value = true;
  settingsError.value = "";
  try {
    const next = await bridge.applyTelemetrySettings(settingsPatch.value);
    if (snapshot.value) snapshot.value = { ...snapshot.value, status: next };
    void refreshSnapshot();
    copyState.value = "ready";
    settingsOpen.value = false;
    await nextTick();
    settingsButton.value?.$el.focus();
  } catch (error) {
    settingsError.value = message(error);
  } finally {
    isApplying.value = false;
  }
}

async function copyConnection() {
  copyState.value = "ready";
  connectionError.value = "";
  try {
    await bridge.copyTelemetryConnection();
    copyState.value = "copied";
  } catch (error) {
    connectionError.value = message(error);
  }
}
watch(listenerAddress, () => { copyState.value = "ready"; });
</script>

<template>
  <main class="telemetry ui-controls native-controls" :style="{ top: titleBarHeight + 'px' }">
    <header class="listener-bar">
      <div class="listener-status" role="status">
        <span class="status-dot" :class="status?.state" aria-hidden="true"></span>
        <strong>{{ isListening ? 'Listening' : status?.state === 'error' ? 'Listener unavailable' : status ? 'Stopped' : 'Connecting' }}</strong>
        <code v-if="listenerAddress" :title="listenerAddresses.join('\n')">{{ listenerAddress }}</code>
        <span v-if="isListening" class="scope">{{ status?.config.lan ? 'LAN' : 'Local only' }}</span>
      </div>
      <div class="listener-actions">
        <UiButton variant="quiet" :icon="copyState === 'copied' ? 'check' : 'link'"
          title="Copy telemetry connection details" :aria-label="copyState === 'copied' ? 'Telemetry connection copied' : 'Copy telemetry connection details'"
          :disabled="!isListening" @click="copyConnection" />
        <UiButton ref="settingsButton" variant="quiet" icon="sliders" title="Listener settings" aria-label="Listener settings"
          :pressed="settingsOpen" :aria-expanded="settingsOpen" :disabled="!status" @click="toggleSettings" />
      </div>
    </header>
    <div v-if="pollError || connectionError || (status?.error && (!settingsOpen || !settingsError))" class="notice error" role="alert">
      {{ pollError || connectionError || status?.error }}
    </div>
    <form v-if="settingsOpen" ref="settingsForm" class="settings" aria-label="Listener settings" @submit.prevent="applySettings" @keydown.esc="toggleSettings">
      <div class="setting-fields">
        <label class="port-field" title="Choose 0 to use an available port">
          Port <UiNumberField id="telemetry-port" v-model="port" label="Port, 0 for automatic" :min="0" :max="65535" :step="1" :digits="0" :disabled="isApplying" />
        </label>
        <div class="scope-field" title="Allow local-network clients to connect">
          LAN access <UiToggle v-model="lan" label="Allow local-network access" :disabled="isApplying" />
        </div>
        <div class="scope-field" title="Allow any reachable client to use telemetry. Turn off to enforce pairing and revocation.">
          Trust LAN <UiToggle v-model="trustLan" label="Trust LAN" :disabled="isApplying" />
        </div>
        <UiButton variant="primary" :pending="isApplying" :disabled="!settingsChanged && isListening" @click="applySettings">Apply</UiButton>
      </div>
      <div v-if="settingsError" class="settings-note error" role="alert">{{ settingsError }}</div>
      <div v-else-if="listenerChanged" class="settings-note">Changing the listener address disconnects clients and turns off Agent access.</div>
    </form>
    <div class="monitor-toolbar">
      <UiSegmented v-model="view" label="Telemetry view" :options="viewOptions" />
      <div class="filter-tools">
        <UiSegmented v-if="view === 'traffic'" v-model="direction" label="Traffic direction" :options="directionOptions" />
        <input v-model="search" type="search" aria-label="Filter telemetry" placeholder="Filter" spellcheck="false" />
        <UiButton v-if="view === 'traffic'" variant="quiet" :icon="heldTraffic ? 'play' : 'pause'"
          :title="heldTraffic ? 'Resume traffic' : 'Pause traffic'" :aria-label="heldTraffic ? 'Resume traffic' : 'Pause traffic'"
          :pressed="heldTraffic !== null" @click="toggleTraffic" />
        <UiButton v-if="view !== 'clients'" variant="quiet" icon="inspector" title="Toggle details" aria-label="Toggle details" :pressed="inspector" @click="inspector = !inspector" />
      </div>
    </div>
    <div class="monitor" :class="{ 'with-inspector': inspector && view !== 'clients' }">
      <div class="table-pane">
        <template v-if="view === 'traffic'">
          <table aria-label="Telemetry traffic">
            <thead><tr><th class="time-col">Time</th><th class="direction-col">Dir</th><th class="operation-col">Operation</th><th>Topic</th><th class="peer-col">Peer</th></tr></thead>
            <tbody>
              <tr v-for="event in traffic" :key="event.seq" :class="{ selected: selectedEvent?.seq === event.seq }" @click="inspectEvent(event)">
                <td class="mono"><button class="row-action" type="button"
                  :aria-label="directions[event.direction] + ' ' + event.op + (event.topic ? ' on ' + event.topic : '') + ' at ' + time(event.at)"
                  :aria-pressed="selectedEvent?.seq === event.seq" @click.stop="inspectEvent(event)">{{ time(event.at) }}</button></td>
                <td><span class="direction" :data-direction="event.direction">{{ directions[event.direction] }}</span></td>
                <td :title="event.op">{{ event.op }}</td>
                <td class="mono" :title="event.topic">{{ event.topic ?? '—' }}</td>
                <td class="mono" :title="event.clientName ?? event.clientId ?? event.peer ?? event.connectionId">
                  {{ event.clientName ?? event.clientId ?? event.peer ?? event.connectionId ?? '—' }}
                </td>
              </tr>
            </tbody>
          </table>
          <div v-if="!traffic.length" class="empty">{{ searchTerm || direction !== 'all' ? 'No matching traffic' : 'Waiting for traffic' }}</div>
        </template>
        <template v-else-if="view === 'topics'">
          <table aria-label="Telemetry topics">
            <thead><tr><th>Topic</th><th class="count-col">Retained</th><th class="count-col">Latest</th></tr></thead>
            <tbody>
              <tr v-for="topic in topics" :key="topic.topic" :class="{ selected: selectedTopic === topic.topic }" @click="inspectTopic(topic.topic)">
                <td><button class="row-action mono" type="button" :title="topic.topic" :aria-pressed="selectedTopic === topic.topic" @click.stop="inspectTopic(topic.topic)">{{ topic.topic }}</button></td>
                <td class="mono number">{{ topic.entries }}</td><td class="mono number">{{ topic.latestSeq === null ? '—' : '#' + topic.latestSeq }}</td>
              </tr>
            </tbody>
          </table>
          <div v-if="!topics.length" class="empty">{{ searchTerm ? 'No matching topics' : 'No topics yet' }}</div>
        </template>
        <template v-else-if="view === 'connections'">
          <table aria-label="Active WebSocket connections">
            <thead><tr><th>Peer</th><th>Topic</th><th class="time-col">Connected</th></tr></thead>
            <tbody>
              <tr v-for="peer in peers" :key="peer.id" :class="{ selected: selectedPeer?.id === peer.id }" @click="inspectPeer(peer)">
                <td><button class="row-action mono" type="button" :title="peer.clientName ?? peer.clientId ?? peer.address"
                  :aria-pressed="selectedPeer?.id === peer.id" @click.stop="inspectPeer(peer)">{{ peer.clientName ?? peer.clientId ?? peer.address }}</button></td>
                <td class="mono" :title="peer.topic">{{ peer.topic }}</td>
                <td class="mono">{{ time(peer.connectedAt) }}</td>
              </tr>
            </tbody>
          </table>
          <div v-if="!peers.length" class="empty">{{ searchTerm ? 'No matching connections' : 'No active WebSocket connections' }}</div>
        </template>
        <div v-else-if="view === 'clients'" class="client-pane">
          <p v-if="clientError || pairing?.storageError" class="notice error" role="alert">{{ clientError || pairing?.storageError }}</p>
          <section aria-label="Pairing requests">
            <h2>Pairing requests</h2>
            <ul v-if="pendingClients.length" class="client-list">
              <li v-for="client in pendingClients" :key="client.id">
                <div class="client-info">
                  <strong>{{ client.name }}</strong>
                  <code class="mono" aria-label="Fingerprint">{{ client.fingerprint }}</code>
                  <div class="client-meta">
                    <code>{{ client.address }}</code>
                    <span v-if="client.origin" :title="client.origin">{{ client.origin }}</span>
                    <time :datetime="new Date(client.requestedAt).toISOString()">{{ clientClock.format(client.requestedAt) }}</time>
                  </div>
                </div>
                <div class="client-actions">
                  <UiButton :aria-label="'Reject ' + client.name" :disabled="!!clientAction && !pendingAction(client.id, 'deny')"
                    :pending="pendingAction(client.id, 'deny')" @click="actOnClient(client.id, 'deny')">Reject</UiButton>
                  <UiButton variant="primary" :aria-label="'Approve ' + client.name" :disabled="!!clientAction && !pendingAction(client.id, 'approve')"
                    :pending="pendingAction(client.id, 'approve')" @click="actOnClient(client.id, 'approve')">Approve</UiButton>
                </div>
              </li>
            </ul>
            <p v-else class="notice">{{ searchTerm ? 'No matching requests' : 'No pending requests' }}</p>
          </section>
          <section aria-label="Paired clients">
            <h2>Paired clients</h2>
            <ul v-if="pairedClients.length" class="client-list">
              <li v-for="client in pairedClients" :key="client.id">
                <div class="client-info">
                  <strong>{{ client.name }}</strong>
                  <code class="mono" aria-label="Fingerprint">{{ client.fingerprint }}</code>
                  <div class="client-meta">
                    <time :datetime="new Date(client.pairedAt).toISOString()">Paired {{ clientClock.format(client.pairedAt) }}</time>
                  </div>
                </div>
                <div class="client-actions">
                  <UiButton variant="danger" :aria-label="'Revoke ' + client.name" :disabled="!!clientAction && !pendingAction(client.id, 'revoke')"
                    :pending="pendingAction(client.id, 'revoke')" @click="actOnClient(client.id, 'revoke')">Revoke</UiButton>
                </div>
              </li>
            </ul>
            <p v-else class="notice">{{ searchTerm ? 'No matching clients' : 'No paired clients' }}</p>
          </section>
        </div>
      </div>
      <aside v-if="inspector && view !== 'clients'" ref="detailsPane" class="inspector" aria-label="Telemetry details">
        <template v-if="view === 'traffic' && selectedEvent">
          <h2><span class="direction" :data-direction="selectedEvent.direction">{{ directions[selectedEvent.direction] }}</span> {{ selectedEvent.op }}</h2>
          <dl class="telemetry-properties">
            <dt>Timestamp</dt><dd class="mono">{{ new Date(selectedEvent.at).toISOString() }}</dd>
            <template v-if="selectedEvent.topic"><dt>Topic</dt><dd class="mono">{{ selectedEvent.topic }}</dd></template>
            <template v-if="selectedEvent.transport"><dt>Transport</dt><dd>{{ selectedEvent.transport.toUpperCase() }}</dd></template>
            <template v-if="selectedEvent.clientName"><dt>Client</dt><dd>{{ selectedEvent.clientName }}</dd></template>
            <template v-if="selectedEvent.clientId"><dt>Fingerprint</dt><dd class="mono">{{ selectedEvent.clientId }}</dd></template>
            <template v-if="selectedEvent.peer"><dt>{{ selectedEvent.direction === 'tx' ? 'Recipient' : 'Peer' }}</dt><dd class="mono">{{ selectedEvent.peer }}</dd></template>
            <template v-if="selectedEvent.connectionId"><dt>Connection</dt><dd class="mono">{{ selectedEvent.connectionId }}</dd></template>
            <template v-if="selectedEvent.origin"><dt>Origin</dt><dd class="mono">{{ selectedEvent.origin }}</dd></template>
            <template v-if="selectedEvent.bytes !== undefined"><dt>Size</dt><dd class="mono">{{ selectedEvent.bytes }} B</dd></template>
            <template v-if="selectedEvent.detail"><dt>Detail</dt><dd>{{ selectedEvent.detail }}</dd></template>
          </dl>
          <p v-if="eventDetailError" class="notice error" role="alert">{{ eventDetailError }}</p>
          <TelemetryEntryDetails v-if="eventEntry" :entry="eventEntry" />
          <p v-else-if="eventEntry === null" class="notice">Entry #{{ selectedEvent.entrySeq }} is no longer retained.</p>
          <template v-if="eventData != null">
            <h3>Traffic data</h3>
            <pre>{{ JSON.stringify(eventData, null, 2) }}</pre>
          </template>
          <p v-else-if="eventData === null" class="notice">Traffic data is no longer retained.</p>
        </template>
        <template v-else-if="view === 'topics' && selectedTopic">
          <h2 class="mono" :title="selectedTopic">{{ selectedTopic }}</h2>
          <UiSegmented v-model="topicMode" label="Topic entries" :options="topicModes" />
          <template v-if="topicMode === 'history'">
            <p v-if="historyError" class="notice error" role="alert">{{ historyError }}</p>
            <ul v-if="history?.entries.length" class="history-list" aria-label="Topic history">
              <li v-for="item in history.entries" :key="item.seq">
                <button type="button" :aria-pressed="item.seq === selectedHistorySeq" class="history-row mono" @click="inspectTopicEntry(item.topic, item.seq)">
                  <span>#{{ item.seq }}</span><span>{{ time(item.receivedAt) }}</span><span>{{ item.source.transport.toUpperCase() }}</span>
                </button>
              </li>
            </ul>
            <p v-else-if="history" class="notice">No retained entries</p>
            <p v-if="history?.gap" class="notice">Some older entries have been removed.</p>
            <div v-if="historyCursor !== null || history?.nextCursor != null" class="paging">
              <UiButton v-if="historyCursor !== null" @click="historyCursor = null">Newest</UiButton>
              <UiButton v-if="history?.nextCursor != null" @click="historyCursor = history.nextCursor">Older</UiButton>
            </div>
          </template>
          <TelemetryEntryDetails v-if="topicEntry" :entry="topicEntry" />
          <p v-else-if="topicEntryError" class="notice error" role="alert">{{ topicEntryError }}</p>
          <p v-else-if="topicEntry === null" class="notice">{{ selectedHistorySeq === undefined ? 'No retained entry' : 'This entry is no longer retained.' }}</p>
        </template>
        <template v-else-if="view === 'connections' && inspectedPeer">
          <h2>WebSocket</h2>
          <dl class="telemetry-properties">
            <dt>Status</dt><dd>{{ selectedPeerStatus }}</dd>
            <template v-if="inspectedPeer.clientName"><dt>Client</dt><dd>{{ inspectedPeer.clientName }}</dd></template>
            <template v-if="inspectedPeer.clientId"><dt>Fingerprint</dt><dd class="mono">{{ inspectedPeer.clientId }}</dd></template>
            <dt>Peer</dt><dd class="mono">{{ inspectedPeer.address }}</dd>
            <dt>Connection</dt><dd class="mono">{{ inspectedPeer.id }}</dd>
            <dt>Topic</dt><dd class="mono">{{ inspectedPeer.topic }}</dd>
            <dt>Connected</dt><dd class="mono">{{ new Date(inspectedPeer.connectedAt).toISOString() }}</dd>
            <template v-if="inspectedPeer.origin"><dt>Origin</dt><dd class="mono">{{ inspectedPeer.origin }}</dd></template>
          </dl>
        </template>
        <div v-else class="empty inspector-empty">
          <UiIcon name="inspector" :size="22" />
          <span>{{ view === 'traffic' ? 'Select a traffic item' : view === 'topics' ? 'Select a topic' : 'Select a connection' }}</span>
        </div>
      </aside>
    </div>
  </main>
  <TitleBar title="Telemetry" hide-agent @height="titleBarHeight = $event" />
</template>

<style scoped>
.telemetry {
  position: fixed;
  inset: 0;
  display: flex;
  flex-direction: column;
  color: var(--ui-text);
  background: var(--bg-app);
  font: 13px/1.4 system-ui, sans-serif;
  color-scheme: dark;
}
.listener-bar, .monitor-toolbar, .settings, .notice.error { flex: none; }
.listener-bar, .monitor-toolbar, .setting-fields { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.listener-bar { min-height: 42px; padding: 6px 12px; border-bottom: 1px solid var(--ui-divider); background: var(--bg-panel-alt); }
.listener-status, .listener-actions, .filter-tools { display: flex; align-items: center; gap: 7px; min-width: 0; }
.listener-status strong { font-weight: 610; white-space: nowrap; }
.listener-status code { color: var(--text-dim); margin-left: 5px; font: 12px var(--ui-mono); }
.status-dot { flex: 0 0 7px; height: 7px; border-radius: 50%; background: var(--text-faint); }
.status-dot.listening { background: var(--ok); }
.status-dot.error { background: var(--danger-text); }
.scope { margin-left: 4px; font-size: 12px; color: var(--ui-muted); white-space: nowrap; }
.monitor-toolbar { min-height: 41px; padding: 6px 12px; border-bottom: 1px solid var(--ui-divider); }
input:not([role]) {
  width: 100%;
  min-width: 0;
  height: var(--ui-control-height);
  padding: 0 7px;
  border: 1px solid var(--ui-border);
  border-radius: var(--ui-radius);
  background: var(--ui-bg);
  font: inherit;
  color: var(--ui-text);
}
input:focus-visible { outline: 2px solid var(--ui-focus); outline-offset: 1px; }
.filter-tools input { width: clamp(64px, 16vw, 180px); }
.settings { background: var(--bg-panel-alt); padding: 10px 12px; border-bottom: 1px solid var(--ui-divider); }
.settings-note { margin-top: 8px; color: var(--ui-muted); }
.setting-fields { align-items: end; justify-content: flex-start; }
.setting-fields :is(label, .scope-field) { display: grid; gap: 4px; color: var(--ui-muted); font-size: 12px; white-space: nowrap; }
.port-field { width: 80px; }
.scope-field { width: 75px; }
.settings-note.error, .notice.error { color: var(--danger-text); }
.notice { margin: 8px 0; color: var(--ui-muted); }
.telemetry > .notice { margin: 0; padding: 7px 12px; background: var(--danger-bg); border-bottom: 1px solid var(--ui-divider); }
.monitor { flex: 1; min-height: 0; display: grid; grid-template-columns: minmax(0, 1fr); }
.monitor.with-inspector { grid-template-columns: minmax(0, 1fr) minmax(270px, 33%); }
.table-pane, .inspector { overflow: auto; min-width: 0; }
.table-pane { background: var(--bg-app); }
.client-pane { padding: 12px; }
.client-pane > .notice { margin-top: 0; }
.client-pane section + section { margin-top: 18px; }
.client-pane h2 { margin: 0 0 6px; font-size: 13px; font-weight: 650; }
.client-list { margin: 0; padding: 0; list-style: none; border-block-start: 1px solid var(--ui-divider); }
.client-list li { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px 12px; padding: 8px 0; border-block-end: 1px solid var(--ui-divider); }
.client-info { display: grid; flex: 1 1 240px; min-width: 0; gap: 3px; overflow-wrap: anywhere; }
.client-info strong { font-weight: 610; }
.client-meta { display: flex; gap: 2px 10px; flex-wrap: wrap; color: var(--ui-muted); font-size: 12px; }
.client-actions { display: flex; gap: 6px; }
.inspector { padding: 12px; border-inline-start: 1px solid var(--ui-divider); background: var(--bg-elevated); }
.inspector h2 { font-size: 14px; font-weight: 650; margin: 0 0 9px; overflow-wrap: anywhere; }
table { width: 100%; table-layout: fixed; border-spacing: 0; text-align: left; }
tr { height: 29px; }
th { position: sticky; top: 0; z-index: 1; background: var(--bg-panel-alt); color: var(--text-muted); font-size: 12px; font-weight: 550; }
th, td { padding: 3px 8px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; border-bottom: 1px solid var(--ui-divider); }
th:first-child, td:first-child { padding-inline-start: 12px; }
.time-col { width: 112px; }
.direction-col { width: 62px; }
.operation-col { width: 22%; }
.peer-col { width: 29%; }
.count-col { width: 78px; text-align: right; }
.number { text-align: right; }
tbody > tr { cursor: pointer; }
tbody > tr:hover, tbody > tr:focus-within { background: var(--ui-hover); }
tbody > tr.selected { background: var(--ui-selected); }
.row-action { appearance: none; border: 0; background: transparent; display: block; max-width: 100%; overflow: hidden; padding: 0; color: inherit; font: inherit; cursor: inherit; text-overflow: ellipsis; white-space: nowrap; }
.row-action:focus-visible, .history-row:focus-visible { outline: 2px solid var(--ui-focus); outline-offset: -1px; border-radius: 2px; }
.mono, :deep(.mono) { font-family: var(--ui-mono); font-variant-numeric: tabular-nums; font-size: 11px; }
.row-action.mono { font-family: var(--ui-mono); font-size: 11px; }
h2.mono { font-size: 13px; }
.direction { font-size: 11px; font-weight: 650; color: var(--text-muted); }
.direction[data-direction='rx'] { color: var(--accent-bright); }
.direction[data-direction='tx'] { color: var(--warn); }
.empty { display: grid; min-height: 100px; place-items: center; color: var(--ui-muted); text-align: center; padding: 10px; }
.inspector-empty { height: 100%; align-content: center; gap: 7px; }
:deep(.telemetry-properties) { display: grid; grid-template-columns: minmax(68px, max-content) minmax(0, 1fr); gap: 5px 10px; margin: 11px 0; }
:deep(.telemetry-properties dt) { color: var(--ui-muted); font-size: 12px; }
:deep(.telemetry-properties dd) { margin: 0; overflow-wrap: anywhere; }
.entry-details { padding-top: 2px; border-top: 1px solid var(--ui-divider); }
:deep(h3) { font-size: 12px; font-weight: 600; margin: 14px 0 6px; }
:deep(pre) {
  margin: 0;
  padding: 9px 11px;
  background: var(--bg-panel-alt);
  border: 1px solid var(--ui-divider);
  border-radius: var(--ui-radius);
  color: var(--text-strong);
  font: 11px/1.55 var(--ui-mono);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.history-list { list-style: none; margin: 9px 0; padding: 0; max-height: 170px; overflow: auto; border: 1px solid var(--ui-divider); border-radius: var(--ui-radius); }
.history-list li + li { border-top: 1px solid var(--ui-divider); }
.history-row { display: grid; grid-template-columns: minmax(38px, 1fr) max-content max-content; width: 100%; align-items: center; gap: 9px; text-align: left; color: inherit; background: transparent; padding: 5px 7px; border: 0; cursor: pointer; }
.history-row:hover { background: var(--ui-hover); }
.history-row[aria-pressed='true'] { background: var(--ui-selected); }
.paging { display: flex; gap: 6px; margin-bottom: 9px; }
@media (max-width: 770px) {
  .monitor.with-inspector { grid-template-columns: minmax(0, 1fr); grid-template-rows: fit-content(44%) minmax(100px, 1fr); }
  .inspector { border-inline-start: 0; border-top: 1px solid var(--ui-divider); }
}
@media (max-width: 500px) {
  .monitor-toolbar { gap: 6px; padding-inline: 7px; flex-wrap: wrap; }
  .monitor-toolbar :deep(.ui-segmented .ui-control) { padding-inline: 4px; }
  .filter-tools { flex: 1; gap: 4px; }
  .filter-tools input { flex: 1; }
  th, td { padding-inline: 5px; }
  th:first-child, td:first-child { padding-inline-start: 7px; }
  .time-col { width: 86px; }
  .direction-col { width: 51px; }
}
</style>
