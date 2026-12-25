// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// What a window knows of the TeleCanvas display while it is open, and what it can ask of it.
// spec: docs/spec/orchestration/orchestrator-runtime.md#telecanvas-readout

import { onUnmounted, ref, shallowRef } from "vue";
import type { AppConfig } from "@lib/config";
import { TARGET_SHOW } from "@lib/target-display";
import { IDLE_TELECANVAS_STATUS, NO_CANVAS, teleCanvasTargetOf, type CanvasStatus, type TeleCanvasStatus, type TeleCanvasTarget } from "@lib/telecanvas";
import type { Size } from "@lib/telecanvas-peer";
import { useConnectorState } from "@src/connector/use-connector";

const POLL_MS = 1_000;

export function useTeleCanvas(config: AppConfig) {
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

  const showing = ref(false);
  async function run(command: string) {
    showing.value = command === TARGET_SHOW;
    // The display's status names what went wrong.
    await bridge.invokeConnectorCommand(command).catch(() => {});
    showing.value = false;
    void read();
  }
  const setPanel = (size: Size | null) => void bridge.setCanvasPanel(size).then(read, read);
  const listen = () => void bridge.applyConnectorSettings({ enabled: true }).then(state => { connector.value = state; }).catch(() => {});

  function choose({ mode, url, port }: Partial<TeleCanvasTarget>) {
    if (mode !== undefined) config.tele_canvas_mode = mode;
    if (url !== undefined) config.tele_canvas_url = url.trim();
    if (port !== undefined) config.tele_canvas_port = port;
  }
  return { host, canvas, connector, showing, run, setPanel, listen, choose };
}
