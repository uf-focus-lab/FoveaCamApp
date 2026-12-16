import { fileURLToPath } from "node:url";
import { parentPort, Worker, workerData } from "node:worker_threads";
import { createDecoderEyeMerger, type DecoderEyePatch, type DecoderEyes } from "@lib/decoder-transport.js";
import { Channel, topic, type Endpoint } from "@lib/orchestrator/protocol.js";
import type { RingReadout } from "@lib/ring-code.js";
import { mirrorLink } from "@modules/mirror-link/contract.js";
import { AgentRuntime } from "../orchestrator/agent-runtime.js";
import { Hub, ServerSession } from "../orchestrator/runtime.js";

const summaryTopic = "benchmark:renderer-summary";
const roles = ["L", "R"] as const;
type ReplayWindow = { firstSteady: number; firstJump: number; lastSequence: number };
type RendererSummary = Record<keyof DecoderEyes, { steady: number; jump: number; seq: number }>;

function openChannel(port: Worker | NonNullable<typeof parentPort>): Channel {
  const endpoint: Endpoint = {
    post: value => port.postMessage(value),
    onMessage: receive => { port.on("message", receive); },
    close: () => {},
  };
  return new Channel(endpoint);
}

function runRenderer(window: ReplayWindow) {
  const channel = openChannel(parentPort!);
  const merge = createDecoderEyeMerger();
  let latest: DecoderEyes = { L: null, R: null };
  const report: RendererSummary = { L: { steady: 0, jump: 0, seq: 0 }, R: { steady: 0, jump: 0, seq: 0 } };
  const stream = topic.stream("mirror-link", "ring");
  channel.on(stream, ({ id, wire }: { id: number; wire: DecoderEyePatch }) => {
    latest = merge(latest, wire);
    channel.emit(topic.streamAck("mirror-link", "ring"), { id });
    for (const role of roles) {
      const seq = latest[role]?.source?.seq;
      const stats = report[role];
      if (seq === undefined || seq <= stats.seq) continue;
      stats.seq = seq;
      if (seq >= window.firstJump) stats.jump++;
      else if (seq >= window.firstSteady) stats.steady++;
    }
    if (roles.every(role => report[role].seq === window.lastSequence))
      channel.emit(summaryTopic, report);
  });
  channel.declareFrameInterest(stream);
}

/** Exercise actual session telemetry and renderer credit over a copy-based
 * MessagePort. The renderer consumer reconstructs grids but does no painting. */
export function attachReplayRenderer(window: ReplayWindow) {
  const worker = new Worker(fileURLToPath(import.meta.url), { workerData: { replayRenderer: window } });
  const channel = openChannel(worker);
  const hub = new Hub();
  const session = hub.add(new ServerSession("mirror-link", mirrorLink));
  const agent = new AgentRuntime(hub);
  const summary = Promise.withResolvers<RendererSummary>();
  channel.on(summaryTopic, value => summary.resolve(value as RendererSummary));
  worker.on("error", error => summary.reject(error));
  session.attach(channel);
  session.subscribe(channel, { passive: true });
  let ring: DecoderEyes = { L: null, R: null };
  return {
    publish(role: keyof DecoderEyes, readout: RingReadout) {
      ring = { ...ring, [role]: readout };
      session.telemetry({ ring });
    },
    summary: summary.promise,
    async close() {
      session.detach(channel);
      channel.close();
      agent.dispose();
      await worker.terminate();
    },
  };
}

const replayRenderer = (workerData as { replayRenderer?: ReplayWindow } | null)?.replayRenderer;
if (replayRenderer) runRenderer(replayRenderer);
