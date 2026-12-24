<script setup lang="ts">
import { computed, onUnmounted, ref, shallowRef, watch } from "vue";
import type { AgentStatus } from "@lib/agent/types";
import type { ConnectorConfig } from "@lib/connector/types";
import StateGlyph from "@src/components/StateGlyph.vue";
import UiButton from "@src/ui/UiButton.vue";
import UiIcon from "@src/ui/UiIcon.vue";
import UiNumberField from "@src/ui/UiNumberField.vue";
import UiSegmented from "@src/ui/UiSegmented.vue";
import UiToggle from "@src/ui/UiToggle.vue";
import CopyButton from "./CopyButton.vue";
import { commandGroups, connectUrls, formatAge, lastOperationOf, OPERATION_STATUS } from "./model";
import OperationLog from "./OperationLog.vue";
import { useClock, useConnectorState, useOperations } from "./use-connector";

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
const scopes = [{ value: "local", label: "This Mac" }, { value: "lan", label: "LAN" }] as const;

const addresses = computed(() => connectUrls(state.value));
const chosenHost = ref("");
const address = computed(() => addresses.value.find(({ host }) => host === chosenHost.value) ?? addresses.value[0]);
const listening = computed(() => state.value.urls.length > 0);
const url = computed(() => state.value.urls[addresses.value.indexOf(address.value)] ?? "");

const code = shallowRef<AgentStatus>();
const codeBusy = ref(false);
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

const KIND_MARKS: [RegExp, string][] = [[/strip|led/i, "pattern-saw"], [/platform|stage|tilt/i, "crosshair"], [/camera/i, "camera"]];
const filter = ref("");
const peers = computed(() => state.value.peers.map(peer => ({
  ...peer, mark: KIND_MARKS.find(([kind]) => kind.test(peer.kind))?.[1], last: lastOperationOf(operations.value, peer.name),
})));
const groups = computed(() => commandGroups(state.value));
const running = computed(() => new Set(operations.value.filter(({ status }) => status === "running").map(({ command }) => command)));

function run(command: string) {
  refused.value = "";
  // The log carries the outcome.
  bridge.invokeConnectorCommand(command).catch(() => {});
}
</script>

<template>
  <div class="connector-panel">
    <header>
      <UiToggle :model-value="config.enabled" label="Connector" title="Connector" :disabled="applying"
        @update:model-value="apply({ enabled: $event })" />
      <UiSegmented :model-value="config.scope" label="Reachable from" :options="scopes"
        @update:model-value="$event && apply({ scope: $event })" />
      <div class="url" :class="{ off: !listening }" :title="state.urls.join('\n')">
        <span>ws://</span>
        <select v-if="addresses.length > 1" v-model="chosenHost" aria-label="Address">
          <option v-for="{ host }, i in addresses" :key="host" :value="i ? host : ''">{{ host }}</option>
        </select>
        <span v-else>{{ address.host }}</span>
        <span>:</span>
        <UiNumberField class="port" :model-value="port" label="Port" :min="0" :max="65535" :step="1" :digits="0"
          :disabled="applying" @update:model-value="setPort" />
        <span>{{ address.path }}</span>
        <span v-if="fault" class="fault" role="alert" :title="fault"><StateGlyph state="fault" :size="12" /><span>{{ fault }}</span></span>
      </div>
      <CopyButton :text="url" title="Copy URL" :disabled="!listening" />
      <div class="code" title="JavaScript, patches and hooks · bearer token · off at every launch">
        <span>Code</span>
        <UiToggle :model-value="code?.enabled ?? false" label="Code access" :disabled="codeBusy || !listening"
          @update:model-value="setCodeAccess" />
        <CopyButton :copy="() => bridge.copyAgentConnection()" title="Copy code connection and token" :disabled="!code?.enabled" />
      </div>
    </header>

    <div class="directory">
      <section class="peers" aria-label="Accessories">
        <button v-for="peer in peers" :key="peer.name" type="button" class="peer" :title="`${peer.kind} · ${peer.address}`"
          :aria-pressed="filter === peer.name" @click="filter = filter === peer.name ? '' : peer.name">
          <span class="kind"><UiIcon v-if="peer.mark" :name="peer.mark" :size="13" /><b v-else>{{ (peer.kind || peer.name)[0].toUpperCase() }}</b></span>
          <span class="name">{{ peer.name }}</span>
          <span class="age">{{ formatAge(now - peer.connectedAt) }}</span>
          <template v-if="peer.last">
            <StateGlyph :state="OPERATION_STATUS[peer.last.status]" :size="12" :title="peer.last.error?.code ?? peer.last.status" />
            <span class="last">{{ peer.last.command }}</span>
            <span class="age">{{ formatAge(now - peer.last.t) }}</span>
          </template>
        </button>
        <div v-if="!peers.length" class="none">No accessories</div>
      </section>
      <section class="commands" aria-label="Commands">
        <template v-for="group in groups" :key="group.owner">
          <span class="owner" :title="group.owner">{{ group.owner }}</span>
          <span class="list">
            <template v-for="command in group.commands" :key="command.id">
              <UiButton v-if="command.runnable" class="run" icon="play" :title="command.title" :aria-label="`Run ${command.id}`"
                :disabled="!command.available" :pending="running.has(command.id)" @click="run(command.id)">{{ command.name }}</UiButton>
              <span v-else class="command" :class="{ unavailable: !command.available }" :title="command.title">{{ command.name }}</span>
            </template>
          </span>
        </template>
      </section>
    </div>

    <OperationLog v-model:filter="filter" window-button />
  </div>
</template>

<style scoped>
.connector-panel { display: flex; flex-direction: column; block-size: 100%; font-size: 12px; line-height: 16px; }
header { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding: 7px 8px; border-block-end: 1px solid var(--ui-divider); }
.url { flex: 1 1 250px; display: flex; align-items: center; min-inline-size: 0; font-family: var(--ui-mono); font-size: 11px; white-space: nowrap; }
.url.off > span:not(.fault), .url.off select { color: var(--text-faint); }
.url select { appearance: none; min-inline-size: 0; padding: 2px 3px; border: 1px solid var(--ui-border); border-radius: 3px; background: var(--ui-surface); color: inherit; font: inherit; }
.port { flex: none; inline-size: 72px; margin-inline: 2px; }
.fault { display: flex; align-items: center; gap: 4px; min-inline-size: 0; margin-inline-start: 4px; color: var(--danger-text); font-family: var(--ui-sans, inherit); }
.fault > span:last-child { overflow: hidden; text-overflow: ellipsis; }
.code { display: flex; align-items: center; gap: 4px; padding-inline-start: 8px; border-inline-start: 1px solid var(--ui-divider); color: var(--ui-muted); }

.directory { flex: 0 1 172px; min-block-size: 66px; overflow-y: auto; border-block-end: 1px solid var(--ui-divider); }
.peers { padding: 3px 4px; border-block-end: 1px solid var(--ui-divider); }
.peer, .none { box-sizing: border-box; block-size: 22px; padding: 0 4px; }
.none { display: flex; align-items: center; color: var(--text-faint); }
.peer {
  display: grid; grid-template-columns: 16px minmax(0, 130px) 36px 14px minmax(0, 1fr) 36px; align-items: center; gap: 6px;
  inline-size: 100%; border: 0; border-radius: 3px; background: none; color: inherit; font: inherit; text-align: start; cursor: pointer;
}
.peer:hover { background: var(--ui-hover); }
.peer[aria-pressed="true"] { background: var(--ui-selected); box-shadow: inset 2px 0 var(--ui-accent); }
.peer:focus-visible { outline: 2px solid var(--ui-focus); outline-offset: -2px; }
.kind { display: grid; place-items: center; color: var(--ui-accent); }
.name, .last, .owner { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.age { color: var(--ui-muted); font-variant-numeric: tabular-nums; text-align: end; white-space: nowrap; }
.last { font-family: var(--ui-mono); font-size: 11px; color: var(--text-dim); }

.commands { display: grid; grid-template-columns: minmax(0, 110px) minmax(0, 1fr); gap: 3px 10px; padding: 5px 8px; }
.owner { line-height: 20px; }
.list { display: flex; flex-wrap: wrap; gap: 2px 10px; }
.command, .commands .run { font-family: var(--ui-mono); font-size: 11px; line-height: 20px; }
.command { color: var(--text-dim); }
.command.unavailable { color: var(--text-disabled); text-decoration: line-through; }
.commands .run { --ui-control-height: 20px; gap: 3px; padding: 0 6px 0 3px; font-weight: normal; }
</style>
