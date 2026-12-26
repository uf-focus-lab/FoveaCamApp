// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// The page side of checker-page.mjs: the overlay of both eyes, on a real session client.
import { createApp, h, nextTick, watch } from "vue";
import { useSession } from "@lib/orchestrator/client";
import { mirrorLink } from "@modules/mirror-link/contract";
import CheckerSpots from "@modules/mirror-link/CheckerSpots.vue";
import { validText } from "@modules/mirror-link/scan-status";

const SECONDS = 6;
const frame = () => new Promise<number>(resolve => requestAnimationFrame(resolve));
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export async function run(workerUrl: string, mark: () => void) {
  const worker = new Worker(workerUrl, { type: "module" });
  const rig = await new Promise<{ cells: number; width: number; height: number }>(resolve => { worker.onmessage = e => resolve(e.data); });
  const { port1, port2 } = new MessageChannel();
  Object.assign(window, { foveaBridge: {
    onOrchestratorDown() {},
    connectOrchestrator() {
      worker.postMessage("port", [port2]);
      window.dispatchEvent(new MessageEvent("message", { data: "orchestrator:port", ports: [port1] }));
    },
  } });
  let updates = 0, telemetry!: ReturnType<typeof useSession<typeof mirrorLink>>["telemetry"];
  createApp({
    setup() {
      ({ telemetry } = useSession(mirrorLink, "mirror-link", { passive: true }));
      watch(() => telemetry.checker, () => { updates++; }, { flush: "sync" });
      const share = () => h("b", telemetry.scan_eyes.L ? validText(telemetry.scan_eyes.L.valid_fraction) : "—");
      return () => [share(), ...(["L", "R"] as const).map(eye => h("svg", { viewBox: `0 0 ${rig.width} ${rig.height}`, width: 480, height: 360 },
        telemetry.checker[eye]?.ok ? [h(CheckerSpots, { readout: telemetry.checker[eye]!, hovered: null })] : []))];
    },
  }).mount(document.body.appendChild(document.createElement("div")));

  // Wait for both eyes to show, then count what each displayed frame receives.
  while (!telemetry.checker.L || !telemetry.checker.R) await sleep(5);
  await nextTick();
  mark();
  let frames = 0, most = 0, longest = 0, shares = 0, shareLateMs = 0, shown = "";
  const before = updates, start = performance.now();
  for (let last = start, seen = updates; performance.now() - start < SECONDS * 1000; frames++) {
    await frame();
    const now = performance.now();
    longest = Math.max(longest, now - last);
    most = Math.max(most, updates - seen);
    last = now;
    const text = document.querySelector("b")!.textContent!;
    if (text !== shown) {
      shares++;
      if (telemetry.scan_eyes.L) shareLateMs = Math.max(shareLateMs, performance.timeOrigin + now - telemetry.scan_eyes.L.hz);
    }
    shown = text;
    seen = updates;
  }
  mark();
  const seconds = (performance.now() - start) / 1000, results = updates - before;
  const elements = document.querySelectorAll("*").length;
  const stopped = performance.now();
  worker.postMessage("stop");
  let framesToClear = 0;
  while (telemetry.checker.L && performance.now() - stopped < 30_000) { await frame(); framesToClear++; }
  return { cells: rig.cells, results, fps: frames / seconds, resultsPerSecond: results / seconds, mostPerFrame: most,
    longestFrameMs: longest, elements, clearedMs: performance.now() - stopped, framesToClear, shares, shareLateMs };
}
Object.assign(window, { checkerPage: { run } });
