<script setup lang="ts">
import { computed, onUnmounted, ref, shallowRef, watch } from "vue";
import type { AgentStatus } from "@lib/agent/types";
import { dialUrl } from "@lib/connector/dial-url";
import type { ConnectorConfig } from "@lib/connector/types";
import StateGlyph from "@src/components/StateGlyph.vue";
import UiButton from "@src/ui/UiButton.vue";
import UiIcon from "@src/ui/UiIcon.vue";
import UiNumberField from "@src/ui/UiNumberField.vue";
import UiSegmented from "@src/ui/UiSegmented.vue";
import UiToggle from "@src/ui/UiToggle.vue";
import { useArmed } from "./arm";
import CopyButton from "./CopyButton.vue";
import { bestHost, CODE_ENDS, CODE_TITLE, commandGroups, connectUrls, dialStatus, exposure, formatAge, isRunning, LAN_TITLE, lastOperationOf, operationStatus, reachOf, reachPatch, seenBy, stoppable } from "./model";
import OperationLog from "./OperationLog.vue";
import RowScroller from "./RowScroller.vue";
import StopButton from "./StopButton.vue";
import { useConnectorState } from "./use-connector";
import { useClock, useOperations } from "./use-operations";

const bridge = window.foveaBridge;
const state = useConnectorState();
const operations = useOperations();
const now = useClock();
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

const applying = ref(false);
const refused = ref("");
async function apply(patch: Partial<ConnectorConfig>) {
  applying.value = true;
  refused.value = "";
  try {
    state.value = await bridge.applyConnectorSettings(patch);
  } catch (error) {
    refused.value = message(error);
  } finally {
    applying.value = false;
    port.value = config.value.port;
    // A new scope or port switches code access off.
    void readCodeAccess();
  }
}
const config = computed(() => state.value.config);
const port = ref(config.value.port);
watch(() => config.value.port, running => { port.value = running; });
function setPort(next: number) {
  port.value = next;
  void apply({ port: next });
}
const fault = computed(() => refused.value || state.value.error);
const reaches = [{ value: "off", label: "Off" }, { value: "local", label: "This Mac" }, { value: "lan", label: "LAN" }] as const;
const exposed = computed(() => exposure(state.value));

const addresses = computed(() => connectUrls(state.value));
const chosenHost = ref("");
const address = computed(() => {
  const best = bestHost(addresses.value.map(({ host }) => host));
  return addresses.value.find(({ host }) => host === chosenHost.value) ?? addresses.value.find(({ host }) => host === best)!;
});
const listening = computed(() => state.value.urls.length > 0);
const url = computed(() => state.value.urls[addresses.value.indexOf(address.value)] ?? "");

const code = shallowRef<AgentStatus>();
const codeBusy = ref(false);
const codeTitle = `${CODE_TITLE}\n${CODE_ENDS}`;
const stopCode = bridge.onAgentStatus(status => { code.value = status; });
const readCodeAccess = async () => { code.value = await bridge.getAgentStatus(); };
void readCodeAccess();
onUnmounted(() => stopCode());
async function setCodeAccess(on: boolean) {
  codeBusy.value = true;
  refused.value = "";
  try {
    code.value = on ? await bridge.enableAgent({ lan: config.value.scope === "lan" }) : await bridge.disableAgent();
  } catch (error) {
    refused.value = message(error);
  } finally {
    codeBusy.value = false;
  }
}

const KIND_MARKS: [RegExp, string][] = [[/display/i, "monitor"], [/strip|led/i, "pattern-saw"], [/platform|stage|tilt/i, "crosshair"], [/camera/i, "camera"]];
const filter = ref("");
const participant = (name: string, title: string, mark?: string, connectedAt?: number) => {
  const last = lastOperationOf(operations.value, name);
  return { name, title, mark, connectedAt, last: last && { operation: last, ...seenBy(last, name), title: `${last.who} → ${last.command}` } };
};
const peers = computed(() => {
  const rows = state.value.peers.map(({ name, kind, address, connectedAt, dial }) =>
    ({ ...participant(name, `${kind} · ${dial ? `dialled ${dial}` : address}`, KIND_MARKS.find(([pattern]) => pattern.test(kind))?.[1], connectedAt), dial }));
  // HTTP clients hold no connection, so they share one row: while active alone, and once they are in the log.
  // The peers the app dials come first and keep their row while they are away.
  const dialed = state.value.dials.map(dial => {
    const at = rows.findIndex(({ dial: url }) => url === dial.url), status = dialStatus(dial), label = dial.url.replace(/^ws:\/\/|\/connect$/g, "");
    if (at >= 0) return { ...rows.splice(at, 1)[0]!, key: dial.url, away: undefined, dial };
    return { ...participant(label, `Dialled · ${dial.url}`, "link"), key: dial.url, last: undefined, dial,
      away: { status, text: dial.fault?.code ?? (dial.state === "idle" ? "off" : dial.state), title: dial.fault ? `${dial.fault.message}${dial.fault.code === "replaced" ? "" : "\nTrying again"}` : dial.state === "idle" ? "The connector is off" : "Connecting" } };
  });
  const agent = participant("agent", "Agent API");
  const inbound = rows.map(row => ({ ...row, key: row.name, away: undefined, dial: undefined }));
  if (agent.last || state.value.activity === "active" && !state.value.peers.length) inbound.push({ ...agent, key: "agent", away: undefined, dial: undefined });
  return [...dialed, ...inbound];
});

const dialText = ref("");
const dialInvalid = computed(() => {
  if (!dialText.value.trim()) return false;
  try { dialUrl(dialText.value); return false; } catch { return true; }
});
async function addDial() {
  if (!dialText.value.trim() || dialInvalid.value) return;
  await apply({ dial: [...config.value.dial, dialUrl(dialText.value)] });
  if (!refused.value) dialText.value = "";
}
const removeDial = (url: string) => apply({ dial: config.value.dial.filter(one => one !== url) });
const groups = computed(() => commandGroups(state.value).map(group => ({ ...group, commands: group.commands.map(command =>
  armed.value === command.id ? { ...command, title: "Moves hardware · click again to run" } : command) })));
const running = computed(() => new Set(operations.value.filter(isRunning).map(({ command }) => command)));

const { armed, press } = useArmed();
function run(command: string, moves: boolean) {
  if (!press(command, moves)) return;
  refused.value = "";
  // The log carries the outcome.
  bridge.invokeConnectorCommand(command).catch(() => {});
}
</script>

<template>
  <div class="connector-panel">
    <header>
      <UiSegmented class="reach" :title="'Where accessories and HTTP clients can connect from' + (code?.enabled ? '\n' + 'A change turns Code off' : '')" :class="{ lan: exposed.lan }" :model-value="reachOf(config)" label="Listen" :options="reaches"
        @update:model-value="$event && apply(reachPatch($event))">
        <template #option="{ option }">
          <span v-if="option.value === 'lan'" class="lan-option" :title="code?.enabled && !exposed.lan ? LAN_TITLE + '\nChoosing it turns Code off' : LAN_TITLE"><StateGlyph :class="{ hidden: !exposed.lan }" state="warning" :size="12" />LAN</span>
          <template v-else>{{ option.label }}</template>
        </template>
      </UiSegmented>
      <div class="url" :class="{ off: !listening }" :title="state.urls.join('\n')">
        <span>ws://</span>
        <select v-if="addresses.length > 1" :value="address.host" @change="chosenHost = ($event.target as HTMLSelectElement).value" title="Address" aria-label="Address">
          <option v-for="{ host } in addresses" :key="host" :value="host">{{ host }}</option>
        </select>
        <span v-else class="host">{{ address.host }}</span>
        <span>:</span>
        <UiNumberField class="port" :model-value="port" label="Port" :min="0" :max="65535" :step="1" :digits="0"
          :disabled="applying" @update:model-value="setPort" />
        <span>{{ address.path }}</span>
        <CopyButton :text="url" title="Copy URL" :disabled="!listening" />
      </div>
      <div class="code" :class="{ on: code?.enabled }" :title="codeTitle">
        <StateGlyph :class="{ hidden: !code?.enabled }" state="warning" icon="code" :size="12" :title="codeTitle" />
        <span>Code</span>
        <UiToggle :model-value="code?.enabled ?? false" label="Code access" :title="codeTitle" :disabled="codeBusy || !listening"
          @update:model-value="setCodeAccess" />
        <CopyButton :copy="() => bridge.copyAgentConnection()" title="Copy code connection and token" :disabled="!code?.enabled" />
      </div>
    </header>

    <RowScroller class="peers" label="Accessories">
      <div v-for="peer in peers" :key="peer.key" class="peer-row">
        <button type="button" class="peer" :title="peer.title"
          :aria-pressed="filter === peer.name" @click="filter = filter === peer.name ? '' : peer.name">
          <span class="kind"><UiIcon v-if="peer.mark" :name="peer.mark" :size="13" /><b v-else>{{ peer.title[0].toUpperCase() }}</b></span>
          <span class="name"><i v-if="peer.dial" title="The app dials this peer">↗</i>{{ peer.name }}</span>
          <span class="age" title="Connected for">{{ peer.connectedAt === undefined ? "" : formatAge(now - peer.connectedAt) }}</span>
          <template v-if="peer.away">
            <span class="outcome"><StateGlyph :state="peer.away.status" :size="12" :title="peer.away.title" /></span>
            <span class="last" :class="peer.away.status" :title="peer.away.title">{{ peer.away.text }}</span>
          </template>
          <template v-else-if="peer.last">
            <span class="outcome"><StateGlyph v-if="!stoppable(peer.last.operation)" :state="operationStatus(peer.last.operation)" :size="12"
              :title="peer.last.operation.error?.code ?? peer.last.operation.status" /></span>
            <span class="last" :title="peer.last.title"><i>{{ peer.last.arrow }}</i> {{ peer.last.command }}</span>
            <span class="age" title="Last operation">{{ formatAge(now - peer.last.operation.t) }}</span>
          </template>
          <span v-else-if="peer.connectedAt !== undefined" class="outcome"><StateGlyph state="ok" :size="12" title="Connected" /></span>
        </button>
        <StopButton v-if="peer.last && stoppable(peer.last.operation)" :key="peer.last.operation.seq" class="stop" :operation="peer.last.operation" />
        <span v-if="peer.dial" class="dial-acts">
          <UiButton v-if="peer.dial.state === 'error'" variant="quiet" icon="refresh" title="Dial now" :aria-label="`Dial ${peer.name} now`" @click="bridge.redialConnectorPeer(peer.dial.url)" />
          <UiButton v-if="peer.dial.owner === 'settings'" variant="quiet" icon="close" title="Remove" :aria-label="`Remove ${peer.name}`" :disabled="applying" @click="removeDial(peer.dial.url)" />
        </span>
      </div>
      <div v-if="!peers.length" class="none">No accessories</div>
    </RowScroller>
    <form class="dial-add" @submit.prevent="addDial">
      <input v-model="dialText" type="text" :class="{ invalid: dialInvalid }" placeholder="host:port" title="Dial a peer that waits for the app, by its address" aria-label="Address of a peer to dial" :aria-invalid="dialInvalid" spellcheck="false" />
      <StateGlyph v-if="dialInvalid" class="bad" state="fault" title="Not an address" :size="12" />
      <UiButton variant="quiet" icon="plus" title="Dial" aria-label="Dial" :disabled="applying || dialInvalid || !dialText.trim()" @click="addDial" />
      <span class="refused" role="alert" :title="fault || undefined"><template v-if="fault"><StateGlyph state="fault" :size="12" /><span>{{ fault }}</span></template></span>
    </form>
    <RowScroller class="commands" label="Commands">
      <div v-for="group in groups" :key="group.owner" class="group">
        <span class="owner" :title="group.owner">{{ group.owner }}</span>
        <span class="list">
          <template v-for="command in group.commands" :key="command.id">
            <span class="command" :class="{ unavailable: !command.available }" :title="command.title">
              <UiButton v-if="command.runnable" class="run" :icon="armed === command.id ? 'play-armed' : 'play'" :title="command.title"
                :aria-label="[`Run ${command.id}`, command.moves && 'moves hardware', armed === command.id && 'armed'].filter(Boolean).join(', ')"
                :class="{ armed: armed === command.id }" :disabled="!command.available" :pending="running.has(command.id)" @click="run(command.id, command.moves)">
                <span class="text">{{ command.label }}</span><StateGlyph v-if="command.moves" class="moves" state="warning" :size="11" title="Moves hardware" />
              </UiButton>
              <template v-else><span class="text">{{ command.label }}</span><StateGlyph v-if="command.moves" class="moves" state="warning" :size="11" title="Moves hardware" /></template>
            </span>
          </template>
        </span>
      </div>
    </RowScroller>

    <OperationLog v-model:filter="filter" />
  </div>
</template>

<style scoped>
.connector-panel { display: flex; flex-direction: column; block-size: 100%; font-size: 12px; line-height: 16px; }
header { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding: 7px 8px; border-block-end: 1px solid var(--ui-divider); }
.url { flex: 1 0 auto; display: flex; align-items: center; font-family: var(--ui-mono); font-size: 11px; white-space: nowrap; }
.url.off > span, .url.off select { color: var(--text-faint); }
/* As wide as the longest IPv4 address, so the port and Copy stay in place. */
.url select, .url .host { flex: none; box-sizing: border-box; inline-size: calc(15ch + 22px); }
.url .host { padding-inline-start: 7px; }
.url select { block-size: 22px; padding: 0 2px; border: 1px solid var(--ui-border); border-radius: 3px; background: var(--ui-surface); color: inherit; font: inherit; }
.port { flex: none; inline-size: 64px; margin-inline: 2px; }
.hidden { visibility: hidden; }
.lan-option { display: inline-flex; align-items: center; gap: 3px; }
/* Amber, as the glyphs beside them: the listener lets in more than this Mac's commands. */
.reach.lan :deep(.is-selected) { background: color-mix(in srgb, var(--warn) 20%, var(--ui-bg)); color: var(--warn); }
.code.on > span { color: var(--warn); }
.code.on :deep(.ui-toggle-track), .code.on :deep(.ui-toggle:not(:disabled):hover .ui-toggle-track) { background: var(--warn); }
.code.on :deep(.ui-toggle-track span) { background: var(--ui-bg); }
.code { display: flex; align-items: center; gap: 4px; padding-inline-start: 8px; border-inline-start: 1px solid var(--ui-divider); color: var(--ui-muted); }

/* Fixed heights: peers come and go without moving the run buttons. */
.peers { --least-rows: 2; --most-rows: 2; }
.commands { --least-rows: 4; --most-rows: 4; }
.peer-row, .none { box-sizing: border-box; block-size: 20px; margin-block-end: 2px; scroll-snap-align: start; }
.peer-row:last-child, .none, .group:last-child { margin-block-end: 0; }
.peer, .none { padding: 0 4px; }
.none { display: flex; align-items: center; gap: 6px; color: var(--text-faint); white-space: nowrap; }
.refused { flex: 1; display: flex; align-items: center; gap: 5px; min-inline-size: 0; color: var(--danger-text); white-space: nowrap; }
.refused > span:last-child { overflow: hidden; text-overflow: ellipsis; }
.peer-row { display: grid; grid-template-columns: 20px minmax(0, 130px) 36px 18px minmax(0, 1fr) 40px 40px; column-gap: 5px; align-items: center; }
.peer-row > .stop { grid-area: 1 / 4; }
.peer {
  grid-area: 1 / 1 / 2 / -1; display: grid; grid-template-columns: subgrid; align-items: center; block-size: 20px; margin: 0; border: 0; border-radius: 3px; background: none; color: inherit; font: inherit; text-align: start; cursor: pointer;
}
.name i { color: var(--ui-muted); font-style: normal; margin-inline-end: 3px; }
.dial-acts { grid-area: 1 / 7; z-index: 1; display: flex; justify-content: end; --ui-control-height: 20px; }
.dial-add { display: flex; align-items: center; gap: 4px; padding: 3px 18px 3px 8px; border-block-end: 1px solid var(--ui-divider); --ui-control-height: 20px; }
.dial-add input { flex: 1; min-inline-size: 0; block-size: 20px; padding: 0 5px; border: 1px solid var(--ui-border); border-radius: 3px; background: var(--ui-surface); color: inherit; font: 11px/16px var(--ui-mono); }
.dial-add input:focus-visible { outline: 2px solid var(--ui-focus); outline-offset: -1px; }
.dial-add input.invalid { border-color: var(--danger-text); outline-color: var(--danger-text); }
.dial-add .bad { margin-inline: -22px 6px; }
.peer:hover { background: var(--ui-hover); }
.peer[aria-pressed="true"] { background: var(--ui-selected); box-shadow: inset 2px 0 var(--ui-accent); }
.peer:focus-visible { outline: 2px solid var(--ui-focus); outline-offset: -2px; }
.kind { display: grid; place-items: center; color: var(--ui-accent); }
.name, .last, .owner { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.age { color: var(--ui-muted); font-variant-numeric: tabular-nums; text-align: end; white-space: nowrap; }
.last i { color: var(--ui-muted); font-style: normal; }
.last { font-family: var(--ui-mono); font-size: 11px; color: var(--text-dim); }

.last.warning { color: var(--warn); }
.last.fault { color: var(--danger-text); }
.outcome { display: grid; place-items: center; }
.group { display: grid; grid-template-columns: minmax(0, 110px) minmax(0, 1fr); column-gap: 10px; margin-block-end: 2px; padding-inline-start: 4px; }
.owner { line-height: 20px; }
.list { display: flex; flex-wrap: wrap; gap: 2px 10px; }
.command { display: inline-flex; align-items: center; gap: 3px; color: var(--text-dim); font-family: var(--ui-mono); font-size: 11px; line-height: 20px; scroll-snap-align: start; }
.command.unavailable { color: var(--text-faint); }
.unavailable .text { text-decoration: line-through; }
.armed .moves { color: inherit !important; }
.commands .run { font: inherit; --ui-control-height: 20px; gap: 3px; padding: 0 6px 0 3px; font-weight: normal; }
.commands .run :deep(.button-label) { display: inline-flex; align-items: center; gap: 3px; }
.commands .run.armed { border-color: var(--ui-accent); background: var(--ui-accent); color: var(--bg-panel-alt); }
@media (max-height: 420px) { .commands { --least-rows: 2; --most-rows: 2; } }
</style>
