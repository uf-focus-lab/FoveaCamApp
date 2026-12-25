<!-- The TeleCanvas choice bound to the config document, and its display's state while this window is open. -->
<script setup lang="ts">
import { computed, onUnmounted, ref, shallowRef } from "vue";
import { useAppConfig } from "@lib/config";
import { TARGET_CLEAR, TARGET_SHOW } from "@lib/target-display";
import { IDLE_TELECANVAS_STATUS, NO_CANVAS, teleCanvasTargetOf, type CanvasStatus, type TeleCanvasStatus, type TeleCanvasTarget } from "@lib/telecanvas";
import type { Size } from "@lib/telecanvas-peer";
import { useConnectorState } from "@src/connector/use-connector";
import CanvasReadout from "./CanvasReadout.vue";

const POLL_MS = 1_000;
const bridge = window.foveaBridge;
const connector = useConnectorState();
const host = shallowRef<TeleCanvasStatus>(IDLE_TELECANVAS_STATUS);
const canvas = shallowRef<CanvasStatus>(NO_CANVAS);

let closed = false, asking = false, again = false;
async function read() {
  if (asking) { again = true; return; }
  asking = true;
  do {
    again = false;
    const next = await bridge.getCanvasStatus().catch(() => null);
    if (next && !closed) canvas.value = next;
  } while (again && !closed);
  asking = false;
}
const timer = setInterval(() => { if (!document.hidden) void read(); }, POLL_MS);
const stops = [bridge.onCanvasChanged(() => void read()), bridge.onTeleCanvasStatus(status => { host.value = status; })];
onUnmounted(() => { closed = true; clearInterval(timer); stops.forEach(stop => stop()); });
void read();
void bridge.getTeleCanvasStatus().then(status => { host.value = status; }).catch(() => {});

const failure = ref<string | null>(null), showing = ref(false);
async function run(command: string) {
  showing.value = command === TARGET_SHOW;
  failure.value = null;
  try {
    await bridge.invokeConnectorCommand(command);
  } catch (error) {
    failure.value = (error as Error).message.replace(/^Error invoking remote method.*?Error: /, "");
  }
  showing.value = false;
  void read();
}
const setPanel = (size: Size | null) => void bridge.setCanvasPanel(size).then(read, read);
const listen = () => void bridge.applyConnectorSettings({ enabled: true }).then(state => { connector.value = state; }).catch(() => {});

const config = await useAppConfig();
const target = computed(() => teleCanvasTargetOf(config));
function choose({ mode, url, port }: Partial<TeleCanvasTarget>) {
  if (mode !== undefined) config.tele_canvas_mode = mode;
  if (url !== undefined) config.tele_canvas_url = url.trim();
  if (port !== undefined) config.tele_canvas_port = port;
}
</script>

<template>
  <CanvasReadout :target="target" :host="host" :canvas="canvas" :connector="connector" :failure="failure" :showing="showing"
    @choose="choose" @listen="listen" @panel="setPanel" @show-target="run(TARGET_SHOW)" @clear-target="run(TARGET_CLEAR)" />
</template>
