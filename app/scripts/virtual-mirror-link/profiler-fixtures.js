// Browser replay inputs for the original ProfilerWindow. No hardware transport.
import { topic } from '@lib/orchestrator/protocol';
import { controller, system } from '@lib/orchestrator/contracts';
import { manualControl } from '@modules/manual-control/contract';

const video = { kind: 'frame', pixelFormat: 'Mono8', dtype: 'Uint8' };
const imageSources = ['24061501', '24061502', '24061503'];
const topologyNodes = [
  ...imageSources.map(serial => ({
    id: 'camera/' + serial, kind: 'camera', transport: 'native', output: video,
    stats: { ratePerSec: 120, maxIntervalMs: 8.4, utilization: .23 },
  })),
  { id: 'sample/match', kind: 'template-match', transport: 'worker', output: { kind: 'track' },
    stats: { ratePerSec: 60, maxIntervalMs: 17.2, utilization: .62 } },
  { id: 'sample/preview', kind: 'view', transport: 'sink', output: null, stats: { ratePerSec: 60 } },
];
const topologyEdges = [
  ...imageSources.map((serial, index) => ({
    from: 'camera/' + serial, to: 'sample/match', port: ['L', 'C', 'R'][index], type: video,
    tx: { hz: 120, maxIntervalMs: 8.4 }, rx: { hz: 60, maxIntervalMs: 17.2 }, lossy: true, dropPerSec: 60,
  })),
  { from: 'sample/match', to: 'sample/preview', port: 'in', type: { kind: 'track' }, tx: { hz: 60 }, rx: { hz: 60 } },
];

export function installProfilerFixtures(channel) {
  const startedAt = Date.now();
  let seq = 0;
  const loopLag = { mean: .48, max: 1.72 };
  channel.on(topic.subscribe, ({ name }) => {
    if (name === 'system') channel.emit(topic.telemetry(name), { ...system.telemetry, cameraCount: 3, loopLag });
    if (name === 'controller') channel.emit(topic.telemetry(name), { ...controller.telemetry, dv: 200, connected: true, disarm: 'lease',
      motion: {
        lanes: ['L', 'R'].map(() => ({ state: 'streaming', depthUs: 48_000, minDepthUs: 31_000, laps: null, owner: 'sample' })),
        clock: { residualUs: 12, errorUs: 140, driftPpm: 3.1, samples: 120 }, replans: 4, underruns: 0, faults: 0, planningMaxUs: 820, leadUs: 20_000,
        calibrationId: 'sample', lateRetries: 0, plannerFaults: 0, lastPlannerFault: null,
        controller: { maxLoopGapUs: 211, tickJitterUs: 0, maxLateWriteUs: 24, envelopePeak: [0, 0], maxTickBusyUs: null, maxTickPlaybackUs: null },
      },
      serialPressure: { ...controller.telemetry.serialPressure, txSoftFail: 1515 } });
    if (name === 'manual-control') channel.emit(topic.telemetry(name), manualControl.telemetry);
  });
  channel.handle(topic.command('system', 'perfSnapshot'), () => {
    const now = Date.now();
    const uptimeMs = Math.max(1, now - startedAt);
    const window = { startedAt, snapshotAt: now, uptimeMs };
    const count = Math.round(uptimeMs * .12);
    const rate = (ratePerSec, maxIntervalMs) => ({ count: Math.round(uptimeMs * ratePerSec / 1000), ratePerSec, maxIntervalMs });
    const workloads = Object.fromEntries(topologyNodes.slice(0, -1).map(node => [node.id, {
      name: node.kind, window, utilization: node.stats.utilization, busyMs: uptimeMs * node.stats.utilization,
      inputs: node.kind === 'camera' ? {} : { L: rate(60, 17.2), C: rate(60, 17.2), R: rate(60, 17.2) },
      outputs: { frame: rate(node.stats.ratePerSec, node.stats.maxIntervalMs) },
      drops: { total: 0, ratePerSec: 0, byReason: {} },
    }]));
    return {
      timestamp: new Date(now).toISOString(),
      orchestrator: { loopLag },
      frames: { 'sample/preview': { offered: count, sent: Math.floor(count / 2), coalesced: Math.floor(count / 2), bytes: count * 153600 } },
      workloads,
      storeHub: { writes: 0, updates: 0, clears: 0 },
      spans: [{ name: 'Sample replay ready', ms: 15.3, t: startedAt }],
      graph: { seq: ++seq, at: now, nodes: topologyNodes, edges: topologyEdges, roles: Object.fromEntries(imageSources.map((serial, i) => [serial, ['L', 'C', 'R'][i]])) },
      clocks: { sample: { offsetNs: '820000', jitterNs: '64000', samples: 120, method: 'sample' } },
    };
  });
}

export const profilerBridge = {
  getInstanceExits: async () => ({ since: '2026-12-01T09:00:00Z', acked: 41, unacked: 3, outcomes: { acked: 41, died: 2, 'cold-exit': 1 }, recent: [] }),
  setWindowPinned: () => {},
  writePerfSnapshot: async () => 'perf-snapshots/sample-replay.json',
  openPerfSnapshotFolder: async () => {},
  revealPerfSnapshot: async () => {},
};
