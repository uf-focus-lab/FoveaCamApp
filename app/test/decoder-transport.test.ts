import { describe, expect, it } from "vitest";
import { createDecoderEyeMerger, createDecoderResultPacker, createDecoderResultUnpacker, packDecoderReadout, unpackDecoderReadout, createDecoderEyePacker, type DecoderEyePatch, type DecoderEyes } from "../lib/decoder-transport";
import { cameraOrientedGrid, measureCameraGrid } from "../lib/chip-grid-orientation";
import { snapshotDecoderArtifacts } from "../lib/decoder-export";
import { DecoderEpoch } from "../lib/decoder-epoch";
import type { RingReadout } from "../lib/ring-code";
import { Hub, ServerSession } from "../orchestrator/runtime";
import { mirrorLink } from "../modules/mirror-link/contract";
import { AgentRuntime } from "../orchestrator/agent-runtime";
import { Channel, topic } from "../lib/orchestrator/protocol";
import { createEndpointPair, flush } from "./fake-endpoint";
import { summarizeAgentEvent } from "../orchestrator/agent-event-summary";
import { CreditedDelivery, changedFields } from "../orchestrator/credited-stream";

function readout(role = "L", revision = 7): RingReadout {
  const path = Array.from({ length: 640 }, (_, i) => ({ x: i / 7, y: Math.sin(i / 3) }));
  const row = { path, confidences: [.1, .9], valid:[false,true],visibleFractions:[.5,.76], pitches: [3.125, 3.25], minChipPx: 3.125, quality: .7,
    sampling: { boundaries: [0, 3.125, 6.375], sigma: .8, before: path.slice(0, 2), after: path.slice(-2) } };
  return { ok: false, reason: "no ring", circle: null,
    source: { role, seq: 23, seqExact: "9007199254740993", width: 1000, height: 800, scanMode: "sawtooth", profileRevision: revision },
    grid: { status: "ambiguous", quality: .7, aligned: true, rows: [row], traceRows: [row],
      geometry: { kind: "linear", width: 1000, height: 800, domain: "observed-arcs", sampling: { path, lower: path.slice(0, 3), upper: path.slice(-3), positions: [1 / 7, 2 / 7], circular: false } } } };
}

describe("decoder transport boundaries", () => {
  it("summarizes bulk decoder observations before traversing geometry while retaining small and control events", () => {
    const bulk = readout();
    Object.defineProperty(bulk.grid!.rows[0].path![0], "x", { get() { throw new Error("geometry was serialized"); } });
    const event = { session: "mirror-link", event: { kind: "telemetry", patch: { ring: { L: bulk, R: null }, capturing: true } } };
    expect(() => JSON.stringify(summarizeAgentEvent(event))).not.toThrow();
    expect(summarizeAgentEvent(event)).toMatchObject({ event: { patch: { capturing: true, ring: { R: null, L: { source: bulk.source } } } } });
    const small = { session: "mirror-link", event: { kind: "telemetry", patch: { ring: { L: { ok: true, circle: null, text: "ok" }, R: null } } } };
    const status = { session: "mirror-link", event: { kind: "status", status: { error: "camera unavailable" } } };
    expect(summarizeAgentEvent(small)).toBe(small);
    expect(summarizeAgentEvent(status)).toBe(status);
  });
  it("transfers copied exact coordinates without detaching the original, preserving pinned exports", () => {
    const original = readout();
    const pinned = structuredClone(original);
    const exports = snapshotDecoderArtifacts({ L: original });
    const transfer: ArrayBuffer[] = [];
    const wire = packDecoderReadout(original, transfer);
    expect(transfer.length).toBeGreaterThan(0);
    const received = structuredClone(wire, { transfer });
    expect(transfer.every(buffer => buffer.byteLength === 0)).toBe(true);
    const restored = unpackDecoderReadout(received);
    expect(restored).toEqual(original);
    expect(restored.grid!.traceRows![0].visibleFractions).toEqual([.5,.76]);
    expect(snapshotDecoderArtifacts({ L: restored })).toEqual(exports);
    expect(original).toEqual(pinned);
    expect(unpackDecoderReadout(structuredClone(packDecoderReadout(restored)))).toEqual(pinned);
  });

  it.each([{ x: -1, y: 0 }, { x: 0, y: 1 }, { x: 0, y: -1 }])(
    "transfers exact frame measurements and replaces a refitted layout for axis %j", axis => {
      const original = readout();
      const grid = cameraOrientedGrid({ ...original.grid!, geometry: { ...original.grid!.geometry!, axis } });
      const pack = createDecoderResultPacker(), unpack = createDecoderResultUnpacker();
      const receive = (value: RingReadout) => {
        const transfer: ArrayBuffer[] = [];
        const packed = pack({ L: value }, transfer);
        return structuredClone(packed, { transfer });
      };
      expect(unpack(receive({ ...original, grid }))).toEqual({ L: { ...original, grid } });
      const measured = { ...original, grid: measureCameraGrid(grid, [{ quality: .25, confidences: [.83, .06] }]) };
      const wire = receive(measured);
      expect(wire.L).toMatchObject({ $decoderMeasurement: 1, readout: { source: original.source } });
      expect(() => createDecoderResultUnpacker()(wire)).toThrow("unknown layout");
      expect(unpack(wire)).toEqual({ L: measured });
      const refit = { ...measured, grid: { ...measured.grid, geometry: { ...grid.geometry!, origin: { x: 1, y: 2 } } } };
      expect(unpack(receive(refit))).toEqual({ L: refit });
      expect(unpack(receive(measured))).toEqual({ L: measured });
    },
  );

  it("seeds each credited renderer with its own current layout after coalescing and resubscribe", () => {
    const original = readout();
    const fit = (origin: number) => cameraOrientedGrid({
      ...original.grid!,
      geometry: { ...original.grid!.geometry!, axis: { x: 0, y: 1 }, origin: { x: origin, y: 0 } },
    });
    const first = { ...original, grid: fit(0) };
    const newer = { ...original, grid: fit(1) };
    const measured = { ...newer, grid: measureCameraGrid(newer.grid, [{ confidences: [.8, .2], quality: .9 }]) };
    const sent = new Map<string, { id: number; eyes: DecoderEyePatch }>();
    const delivery = new CreditedDelivery<string>(mirrorLink.streams!.ring, (peer, id, eyes) => sent.set(peer, { id, eyes: structuredClone(eyes as DecoderEyePatch) }), message => { throw new Error(message); });
    const empty = { L: null, R: null };
    const mergeSlow = createDecoderEyeMerger(), mergeFast = createDecoderEyeMerger();
    delivery.subscribe("slow", { L: first, R: null });
    delivery.subscribe("fast", { L: first, R: null });
    const slowSeed = sent.get("slow")!, fastSeed = sent.get("fast")!;
    const slowInitial = mergeSlow(empty, slowSeed.eyes), fastInitial = mergeFast(empty, fastSeed.eyes);
    delivery.acknowledge("fast", fastSeed.id, false);
    delivery.offer("slow", { L: newer });
    delivery.offer("fast", { L: newer });
    const fastFit = sent.get("fast")!;
    const fastNewer = mergeFast(fastInitial, fastFit.eyes);
    delivery.acknowledge("fast", fastFit.id, false);
    delivery.offer("slow", { L: measured });
    delivery.offer("fast", { L: measured });
    expect(sent.get("fast")!.eyes.L).toMatchObject({ $decoderMeasurement: 1 });
    expect(mergeFast(fastNewer, sent.get("fast")!.eyes)).toEqual({ L: measured, R: null });
    delivery.acknowledge("slow", slowSeed.id, false);
    expect(sent.get("slow")!.eyes.L).toMatchObject({ $decoder: 1 });
    expect(mergeSlow(slowInitial, sent.get("slow")!.eyes)).toEqual({ L: measured, R: null });
    delivery.unsubscribe("slow");
    delivery.subscribe("slow", { L: measured, R: null });
    expect(createDecoderEyeMerger()(empty, sent.get("slow")!.eyes)).toEqual({ L: measured, R: null });
  });

  it("retries with a full peer seed after a renderer send fails before the ACK", () => {
    const received: DecoderEyePatch[] = [];
    let failed = false;
    const delivery = new CreditedDelivery<string>(mirrorLink.streams!.ring, (_peer, _id, eyes) => {
      if (!failed) { failed = true; throw new Error("test port failure"); }
      received.push(structuredClone(eyes as DecoderEyePatch));
    }, message => expect(message).toContain("test port failure"));
    const L = readout("L"), R = readout("R");
    delivery.subscribe("renderer", { L, R: null });
    delivery.offer("renderer", { R });
    expect(received).toHaveLength(1);
    expect(createDecoderEyeMerger()({ L: null, R: null }, received[0])).toEqual({ L, R });
  });

  it("merges independent eyes, seeds late subscribers and clears old epochs explicitly", () => {
    const mergeDecoderEyes = createDecoderEyeMerger();
    const pack = createDecoderEyePacker();
    const packDecoderEyes = (eyes: DecoderEyes, previous?: DecoderEyes) => pack(changedFields(previous, eyes));
    const initial: DecoderEyes = { L: readout(), R: readout("R") };
    let displayed = mergeDecoderEyes({ L: null, R: null }, structuredClone(packDecoderEyes(initial)));
    const next: DecoderEyes = { L: readout("L", 8), R: initial.R };
    const delta = structuredClone(packDecoderEyes(next, initial));
    expect("R" in delta).toBe(false);
    const retainedRight = displayed.R;
    displayed = mergeDecoderEyes(displayed, delta);
    expect(displayed.L?.source?.profileRevision).toBe(8);
    expect(displayed.R).toBe(retainedRight);
    displayed = mergeDecoderEyes(displayed, packDecoderEyes({ L: null, R: next.R }, next));
    expect(displayed.L).toBeNull();
    expect(displayed.R).toBe(retainedRight);
    expect(mergeDecoderEyes({ L: readout(), R: null }, packDecoderEyes({ L: null, R: null }))).toEqual({ L: null, R: null });
    // The wire roundtrip retains the epoch that the session gates before publication.
    const epoch = new DecoderEpoch();
    epoch.update("L", "sawtooth");
    const current = unpackDecoderReadout(packDecoderReadout(readout("L", epoch.revision("L"))));
    expect(epoch.accepts("L", current, "sawtooth")).toBe(true);
    epoch.invalidate("L");
    expect(epoch.accepts("L", current, "sawtooth")).toBe(false);
  });

  it("publishes compact per-eye deltas while snapshots and trusted hooks retain complete readouts", async () => {
    const hub = new Hub(); const session = hub.add(new ServerSession("mirror-link", mirrorLink));
    const runtime = new AgentRuntime(hub);
    await runtime.request({ kind: "events" });
    const [a, b] = createEndpointPair(); const client = new Channel(a); const server = new Channel(b);
    session.attach(server); const patches: any[] = [];
    const decoderPatches: any[] = [];
    client.on(topic.telemetry(session.name), patch => patches.push(patch));
    client.declareFrameInterest(topic.stream(session.name, "ring"));
    client.on(topic.stream(session.name, "ring"), patch => {
      decoderPatches.push(patch);
      client.emit(topic.streamAck(session.name, "ring"), { id: patch.id });
    });
    session.subscribe(server, { passive: true });
    await flush();
    expect(decoderPatches[0].wire).toEqual({ $decoderEyes: 1, L: null, R: null });
    const eyes = { L: readout(), R: readout("R") };
    let raw: any; const stop = session.observeAgent(event => { raw = event; });
    session.telemetry({ ring: eyes });
    await flush();
    await flush();
    session.telemetry({ ring: { L: readout("L", 8), R: eyes.R } });
    for (let i = 0; i < 4; i++) await flush();
    expect("R" in decoderPatches.at(-1).wire).toBe(false);
    expect(raw.patch.ring.R).toBe(eyes.R);
    expect((session.agentSnapshot() as any).telemetry.ring.R).toEqual(eyes.R);
    const events = await runtime.request({ kind: "events" }) as any;
    expect(events.events.at(-1).value.event.patch.ring.L).toMatchObject({ source: { profileRevision: 8 }, grid: { omitted: "bulk-grid-geometry", rows: 1, columns: 2 } });
    expect(JSON.stringify(events).length).toBeLessThan(4096);
    stop(); runtime.dispose(); client.close(); server.close();
  });

  it("bounds a slow renderer to one inflight grid, merges latest eyes and null clears, and ignores stale rebind acknowledgements", async () => {
    const session = new ServerSession("mirror-link", mirrorLink);
    const [a, b] = createEndpointPair(); const client = new Channel(a); const server = new Channel(b);
    session.attach(server);
    const delivered: any[] = [], telemetry: any[] = [], status: any[] = [];
    client.declareFrameInterest(topic.stream(session.name, "ring"));
    client.on(topic.stream(session.name, "ring"), message => delivered.push(message));
    client.on(topic.telemetry(session.name), patch => telemetry.push(patch));
    client.on(topic.status(session.name), patch => status.push(patch));
    session.subscribe(server, { passive: true }); await flush();
    const seed = delivered[0];
    let current: DecoderEyes = { L: null, R: null };
    for (let revision = 1; revision <= 80; revision++) {
      const side = revision % 2 ? "L" : "R";
      current = { ...current, [side]: readout(side, revision) };
      session.telemetry({ ring: current });
    }
    current = { ...current, R: null };
    session.telemetry({ ring: current, capturing: true });
    session.fail("camera unavailable");
    await flush();
    expect(delivered).toHaveLength(1);
    expect(telemetry.at(-1)).toMatchObject({ capturing: true });
    expect(status.at(-1).error).toBe("camera unavailable");
    expect((session.agentSnapshot() as any).telemetry.ring).toEqual(current);
    const [lateA, lateB] = createEndpointPair(); const lateClient = new Channel(lateA); const lateServer = new Channel(lateB);
    session.attach(lateServer);
    const late: any[] = [];
    lateClient.declareFrameInterest(topic.stream(session.name, "ring"));
    lateClient.on(topic.stream(session.name, "ring"), message => {
      late.push(message);
      lateClient.emit(topic.streamAck(session.name, "ring"), { id: message.id });
    });
    session.subscribe(lateServer, { passive: true }); await flush();
    expect(createDecoderEyeMerger()({ L: null, R: null }, late[0].wire)).toEqual(current);
    client.emit(topic.streamAck(session.name, "ring"), { id: seed.id });
    for (let i = 0; i < 3; i++) await flush();
    expect(delivered).toHaveLength(2);
    const latest = createDecoderEyeMerger()({ L: null, R: null }, delivered[1].wire);
    expect(latest.L?.source?.profileRevision).toBe(79);
    expect(latest.R).toBeNull();
    expect(snapshotDecoderArtifacts(latest)).toEqual(snapshotDecoderArtifacts(current));
    // This new right-eye result must survive while the previous left update
    // is still in flight, and a duplicate old ACK must not release it.
    current = { ...current, R: readout("R", 81) };
    session.telemetry({ ring: current });
    client.emit(topic.streamAck(session.name, "ring"), { id: seed.id });
    for (let i = 0; i < 3; i++) await flush();
    expect(delivered).toHaveLength(2);
    expect(late.at(-1).wire.R.readout.source.profileRevision).toBe(81);
    session.unsubscribe(server, { passive: true });
    session.subscribe(server, { passive: true }); await flush();
    expect(delivered).toHaveLength(3);
    expect(createDecoderEyeMerger()({ L: null, R: null }, delivered[2].wire)).toEqual(current);
    current = { L: null, R: current.R };
    session.telemetry({ ring: current });
    client.emit(topic.streamAck(session.name, "ring"), { id: delivered[1].id });
    for (let i = 0; i < 3; i++) await flush();
    expect(delivered).toHaveLength(3);
    client.emit(topic.streamAck(session.name, "ring"), { id: delivered[2].id });
    for (let i = 0; i < 3; i++) await flush();
    expect(delivered).toHaveLength(4);
    expect(delivered[3].wire).toEqual({ $decoderEyes: 1, L: null });
    session.detach(server); session.detach(lateServer);
    client.close(); server.close(); lateClient.close(); lateServer.close();
  });
});
