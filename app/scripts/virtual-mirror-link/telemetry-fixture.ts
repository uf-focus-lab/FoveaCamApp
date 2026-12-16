import type { FoveaBridge } from "../../electron/bridge";
import { blinkCodeStripPattern, type BlinkCodeStripReport } from "../../lib/telemetry/blinkcode";
import {
  DEFAULT_TELEMETRY_CONFIG,
  type TelemetryEntry,
  type TelemetryEvent,
  type TelemetryJson,
  type TelemetryPairedClient,
  type TelemetryPairingRequest,
  type TelemetryPeer,
  type TelemetryStatus,
} from "../../lib/telemetry/types";

const now = Date.parse("2026-11-23T15:42:18.240Z");
const epoch = "preview-telemetry";
const boardId = "strip-master-1";
const patternTopic = blinkCodeStripPattern(boardId).topic;
const cameraTopic = "rig/cameras";
const publisherFingerprint = "yZsH8FTYkhSp7NG8V1r9EBiVevH17hlEgQe9GaN_zMQ";
const pendingFingerprint = "qS0lDN12rgEaoc3QqQ4HDg3PiD0qSyapGGlZTnjlElw";
const identity = { clientId: publisherFingerprint, clientName: "Bench browser" };
const publisher = { transport: "http", peer: "127.0.0.1", origin: "http://mirrorlink.local", ...identity } as const;
const watcher = { id: "2", address: "127.0.0.1", topic: patternTopic, connectedAt: now - 16_350, origin: publisher.origin, ...identity };
const peers: TelemetryPeer[] = [
  { ...watcher, authenticationRequired: true, authenticated: true },
  { id: "1", address: "127.0.0.1", topic: cameraTopic, connectedAt: now - 18_775, origin: null, authenticationRequired: false, authenticated: false },
];
function checkerReport(jobId: string, dutyBp: number): BlinkCodeStripReport {
  return {
    version: 1, jobId, boardId, state: "active", confirmation: "chain",
    pattern: { kind: "checker", leds: 32, activeLeds: 16, rows: 4, dutyBp, periodUs: 2000, invert: false },
  };
}
const entries: TelemetryEntry[] = [
  { epoch, seq: 21, topic: patternTopic, receivedAt: now - 4_184, publishedAt: now - 4_204, source: publisher,
    payload: checkerReport("checker-7", 4200), metadata: { source: "BlinkCode" } },
  { epoch, seq: 22, topic: cameraTopic, receivedAt: now - 3_110, source: { transport: "app", instanceId: "hw-4" },
    payload: { state: "ready", cameras: ["L", "C", "R"] } },
  { epoch, seq: 23, topic: patternTopic, receivedAt: now - 612, publishedAt: now - 631, source: publisher,
    payload: checkerReport("checker-8", 5000), metadata: { source: "BlinkCode" } },
];
const events: TelemetryEvent[] = [
  { seq: 29, at: now - 22_410, direction: "system", op: "listen", detail: "127.0.0.1:43182" },
  { seq: 30, at: now - 18_775, direction: "system", op: "connect", topic: cameraTopic, peer: "127.0.0.1", connectionId: "1", transport: "ws" },
  { seq: 31, at: now - 16_350, direction: "system", op: "connect", topic: patternTopic, peer: watcher.address, origin: watcher.origin, connectionId: watcher.id, transport: "ws" },
  { seq: 32, at: now - 16_320, direction: "rx", op: "subscribe", topic: patternTopic, peer: watcher.address, origin: watcher.origin, connectionId: watcher.id, transport: "ws", bytes: 27, hasData: true },
  { seq: 33, at: now - 16_318, direction: "tx", op: "subscribed", topic: patternTopic, peer: watcher.address, origin: watcher.origin, connectionId: watcher.id, transport: "ws", bytes: 65, hasData: true },
  { seq: 34, at: now - 4_184, direction: "rx", op: "POST", topic: patternTopic, ...publisher, entrySeq: 21, bytes: 161 },
  { seq: 35, at: now - 4_182, direction: "tx", op: "entry", topic: patternTopic, peer: watcher.address, origin: watcher.origin, connectionId: watcher.id, transport: "ws", entrySeq: 21, bytes: 250 },
  { seq: 36, at: now - 3_109, direction: "tx", op: "entry", topic: cameraTopic, peer: "127.0.0.1", connectionId: "1", transport: "ws", entrySeq: 22, bytes: 192 },
  { seq: 37, at: now - 612, direction: "rx", op: "POST", topic: patternTopic, ...publisher, entrySeq: 23, bytes: 161 },
  { seq: 38, at: now - 610, direction: "tx", op: "entry", topic: patternTopic, peer: watcher.address, origin: watcher.origin, connectionId: watcher.id, transport: "ws", entrySeq: 23, bytes: 253 },
  { seq: 39, at: now - 609, direction: "tx", op: "POST", topic: patternTopic, ...publisher, entrySeq: 23, detail: "201", bytes: 32 },
  { seq: 40, at: now - 18, direction: "rx", op: "GET", topic: patternTopic, ...publisher, bytes: 55, hasData: true },
  { seq: 41, at: now - 16, direction: "tx", op: "GET", topic: patternTopic, ...publisher, entrySeq: 23, detail: "200", bytes: 241 },
];
const trafficData = new Map<number, TelemetryJson>([
  [32, { op: "subscribe", id: "watch-pattern" }],
  [33, { op: "subscribed", id: "watch-pattern", epoch }],
  [40, { search: "view=latest" }],
]);

const entriesFor = (topic: string) => entries.filter(entry => entry.topic === topic);
function summaryFor(topic: string) {
  const history = entriesFor(topic);
  return { topic, entries: history.length, oldestSeq: history[0]?.seq ?? null, latestSeq: history.at(-1)?.seq ?? null, droppedThrough: null };
}
const topics = [patternTopic, cameraTopic].map(summaryFor);

export function installTelemetryFixture(bridge: FoveaBridge) {
  let status: TelemetryStatus = {
    state: "listening", config: DEFAULT_TELEMETRY_CONFIG, port: 43182, host: "127.0.0.1", addresses: ["127.0.0.1"], error: null,
  };
  let pending: TelemetryPairingRequest[] = [];
  let clients: TelemetryPairedClient[] = [{
    id: publisherFingerprint, name: identity.clientName, fingerprint: publisherFingerprint, pairedAt: now - 122_410,
  }];
  const fixture: Pick<FoveaBridge, "getTelemetrySnapshot" | "getTelemetryHistory" | "getTelemetryEntry" | "getTelemetryEventData" |
    "applyTelemetrySettings" | "copyTelemetryConnection" | "approveTelemetryPairing" | "denyTelemetryPairing" | "revokeTelemetryClient"> = {
    getTelemetrySnapshot: async () => ({
      status, epoch, topics, events,
      peers: peers.filter(peer => peer.clientId ? clients.some(client => client.id === peer.clientId) : status.config.trustLan),
      pairing: { pending, clients, storageError: null },
    }),
    getTelemetryEntry: async (topic, seq) => entriesFor(topic).findLast(entry => seq === undefined || entry.seq === seq) ?? null,
    getTelemetryHistory: async (topic, cursor) => ({
      epoch, topic: summaryFor(topic), nextCursor: null, gap: false, through: entries.at(-1)!.seq,
      entries: entriesFor(topic).filter(entry => cursor === null || entry.seq < cursor).reverse()
        .map(({ payload: _payload, metadata: _metadata, ...entry }) => entry),
    }),
    getTelemetryEventData: async seq => trafficData.get(seq) ?? null,
    applyTelemetrySettings: async patch => {
      const config = { ...status.config, ...patch };
      if (config.trustLan) pending = [];
      else if (status.config.trustLan && !clients.some(client => client.id === pendingFingerprint)) {
        pending = [{
          id: "preview-request", name: "Lab laptop", clientId: pendingFingerprint, fingerprint: pendingFingerprint,
          requestedAt: now - 260, expiresAt: now + 120_000, address: "192.0.2.46", origin: "http://localhost:5173",
        }];
      }
      status = {
        ...status, config, port: config.port || 43182, host: config.lan ? "0.0.0.0" : "127.0.0.1",
        addresses: config.lan ? ["127.0.0.1", "192.0.2.45"] : ["127.0.0.1"],
      };
      return status;
    },
    copyTelemetryConnection: async () => {}, // Simulate success without accessing the system clipboard.
    approveTelemetryPairing: async id => {
      const request = pending.find(item => item.id === id);
      if (!request) throw new Error("The pairing request is unavailable.");
      const { clientId, name, fingerprint } = request;
      clients = [...clients, { id: clientId, name, fingerprint, pairedAt: now }];
      pending = pending.filter(item => item.id !== id);
    },
    denyTelemetryPairing: async id => { pending = pending.filter(item => item.id !== id); },
    revokeTelemetryClient: async id => { clients = clients.filter(item => item.id !== id); },
  };
  Object.assign(bridge, fixture);
}
