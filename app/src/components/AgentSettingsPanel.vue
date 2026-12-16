<script setup lang="ts">
import { onMounted, onUnmounted, ref } from "vue";
import type { AgentStatus } from "../../lib/agent/types";
const emit = defineEmits<{ (e: "close"): void }>();
const status = ref<AgentStatus>({ enabled: false, host: null, port: null, lan: false, connections: 0 });
const lan = ref(false), origins = ref(""), busy = ref(false), error = ref(""), copied = ref(false);
let dispose: (() => void) | undefined;
onMounted(async () => {
  dispose = window.foveaBridge?.onAgentStatus(s => { status.value = s; });
  if (window.foveaBridge) status.value = await window.foveaBridge.getAgentStatus();
});
onUnmounted(() => dispose?.());
async function toggle() {
  busy.value = true; error.value = ""; copied.value = false;
  try {
    status.value = status.value.enabled
      ? await window.foveaBridge.disableAgent()
      : await window.foveaBridge.enableAgent({ lan: lan.value, allowedOrigins: origins.value.split(/\n|,/).map(s => s.trim()).filter(Boolean) });
  } catch (e) { error.value = String(e); }
  finally { busy.value = false; }
}
async function copy() { await window.foveaBridge.copyAgentConnection(); copied.value = true; }
</script>
<template>
  <section class="agent-panel" role="dialog" aria-label="Agent API settings">
    <header><strong>Agent API</strong><button @click="emit('close')" aria-label="Close Agent API settings">×</button></header>
    <p>Trusted clients can run JavaScript with full app and operating system permissions. Code is unsandboxed; disabling cannot undo arbitrary side effects or stop code already running.</p>
    <p>Uses the Telemetry listener. Agent access starts off each launch.</p>
    <template v-if="!status.enabled">
      <label title="Requires local-network access in Telemetry settings"><input v-model="lan" type="checkbox" /> Allow Agent API access from the local network</label>
      <p v-if="lan" class="warning">Anyone on the local network with the Agent bearer token can control this app over unencrypted HTTP. Use only a trusted network.</p>
      <label>Allowed browser origins (optional, comma separated)<input v-model="origins" placeholder="http://localhost:3000" /></label>
    </template>
    <p v-else><strong>Enabled</strong> · {{ status.host }}:{{ status.port }} <span v-if="status.lan" class="warning">· LAN access</span></p>
    <p v-if="error" role="alert" class="warning">{{ error }}</p>
    <footer><button :disabled="busy" @click="toggle">{{ status.enabled ? 'Disable and clean up' : 'Enable for this launch' }}</button><button v-if="status.enabled" @click="copy">{{ copied ? 'Copied' : 'Copy connection' }}</button></footer>
  </section>
</template>
<style scoped>
.agent-panel { position: absolute; right: 1rem; top: 100%; width: min(430px, calc(100vw - 2rem)); padding: 18px; box-sizing: border-box; background: var(--bg-chrome, #202226); color: var(--text, #eee); border: 1px solid var(--border, #555); border-radius: 8px; box-shadow: 0 8px 30px #0006; font-size: 13px; line-height: 1.5; -webkit-app-region: no-drag; z-index: 1000; user-select: text; }
header, footer { display: flex; align-items: center; justify-content: space-between; gap: 8px; } header strong { font-size: 16px; } label { display: block; margin: 10px 0; } input:not([type=checkbox]) { display: block; width: 100%; box-sizing: border-box; margin-top: 4px; } .warning { color: #ffb86c; } button { cursor: pointer; }
</style>
