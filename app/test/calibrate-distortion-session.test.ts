import { expect, it, vi } from "vitest";
import { Channel } from "@lib/orchestrator/protocol";
import { nodeId } from "@lib/orchestrator/graph-contract";
import type { UndistortPipeSeam } from "@orchestrator/undistort-pipe";
import { createEndpointPair, flush } from "./fake-endpoint";

const h = vi.hoisted(() => ({
  triple: {} as unknown,
  detect: {} as Record<string, () => void>,
  fit: vi.fn(),
}));

vi.mock("core/Vision", () => ({ findHomography: h.fit }));
vi.mock("core/Geometry", () => ({ area: () => 1 }));
vi.mock("@lib/marker", () => ({
  CORNER_OBJ_POINTS: [],
  transformPoints: () => [],
  relativeToAbsolute: () => [],
  bilinearInterpolate: () => [{ x: 1, y: 2 }],
}));
vi.mock("@orchestrator/calibration", () => ({ acquireTriple: async () => h.triple }));
vi.mock("@orchestrator/graph-topology", () => ({ registerGraphWiring: () => () => {} }));
vi.mock("@orchestrator/controller-node", () => ({
  controllerNode: () => ({ openPosition: () => ({ update: () => {}, close: async () => {} }) }),
}));
vi.mock("@orchestrator/marker-calibration", () => ({
  createTrackerTriple: () => Object.fromEntries(["L", "C", "R"].map((role) => [role, {
    centerAbsolute: { x: 1, y: 2 },
    target: { img_pts: [], obj_pts: [] },
    onDetection: (cb: () => void) => {
      h.detect[role] = cb;
      return () => { delete h.detect[role]; };
    },
  }])),
  detectionViews: () => ({}),
  retarget: () => {},
  stopTriple: () => null,
}));
vi.mock("@orchestrator/raw-recording", () => ({
  createRawRecording: () => ({ active: false, stop: async () => {} }),
}));
vi.mock("@orchestrator/capture-helper", () => ({
  createCaptureHelper: () => ({ build: () => {}, stop: async () => {} }),
  rawTripleShot: () => null,
}));

import calibrateDistortionSession from "@modules/calibrate-distortion/session";

it("publishes each eye's latest fit to its projection pipe and rejects fits finishing after idle", async () => {
  const lhs = nodeId.undistort("L");
  const rhs = nodeId.undistort("R");
  const cleanup: string[] = [];
  const lease = (serial: string) => ({
    camera: { serial, getFeatureInt: () => 16 },
    release: () => cleanup.push(`release ${serial}`),
  });
  h.triple = {
    leases: { L: lease("L"), C: lease("C"), R: lease("R") },
    conv: { A2V: { L: () => ({ x: 0, y: 0 }), R: () => ({ x: 0, y: 0 }) } },
    undistort: { angular: (pts: unknown) => pts },
    configPath: [],
  };
  const broker = {
    connect: () => ({ shmName: "/c", spec: { channels: 4, bytesPerFrame: 4 } }),
    disconnect: () => {},
  };
  const undistort: UndistortPipeSeam = {
    advertise: () => 1,
    unadvertise: (id) => cleanup.push(`unadvertise ${id}`),
    attach: vi.fn(),
    detach: (id) => cleanup.push(`detach ${id}`),
  };
  const push = vi.fn(() => true);
  const session = calibrateDistortionSession(broker as never, {} as never, undistort, push);
  const [a] = createEndpointPair();
  const ch = new Channel(a);
  session.subscribe(ch);
  for (let i = 0; i < 8; i++) await flush();

  expect(undistort.attach).toHaveBeenCalledTimes(2);
  expect(undistort.attach).toHaveBeenCalledWith(nodeId.convert("L"), lhs, {
    homography: true, ringCapacity: 2, transparentBorder: true,
  });
  h.detect.L();
  expect(h.fit).not.toHaveBeenCalled();

  const first = new Float64Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);
  h.fit.mockReturnValue(first);
  h.detect.C();
  await flush();
  expect(push.mock.calls).toEqual([[lhs, 0n, first], [rhs, 0n, first]]);

  let finish!: (fit: Float64Array) => void;
  h.fit.mockReturnValue(new Promise<Float64Array>((resolve) => { finish = resolve; }));
  h.detect.L();
  session.unsubscribe(ch);
  await session.drained();
  finish(first);
  await flush();

  expect(push).toHaveBeenCalledTimes(2);
  expect(cleanup).toEqual([
    `detach ${rhs}`, `unadvertise ${rhs}`, `detach ${lhs}`, `unadvertise ${lhs}`,
    "release L", "release C", "release R",
  ]);
});
