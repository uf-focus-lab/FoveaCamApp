import { expect, it } from "vitest";
import { VisitReconstruction } from "@src/viewer/legacy/visit-reconstruction";

it("reconstructs checkpoint marker stereo from late raw frame identities", () => {
  const reconstruction = new VisitReconstruction();
  reconstruction.addRow({
    kind: "checkpoint", schema: "fovea.visits/v1", rolling: { run: 42 },
    rollingClock: { offsetNs: "100000", toleranceUs: 4, maxSkewUs: 2 },
    recentPlans: [{
      kind: "planned", visit: 3, target: { id: "strip", revision: 4 },
      schedule: { markers: [{ cameras: ["L", "R"] }] },
    }],
    recentEvents: [{
      kind: "marker", visit: 3, run: 42, marker: 0, receivedNs: "301000",
      rollingClock: { offsetNs: "100000", toleranceUs: 4, maxSkewUs: 2 },
      status: 0, triggerUs: 100, triggerEndUs: 200,
      edges: { L: { riseUs: 100, fallUs: 200 }, R: { riseUs: 101, fallUs: 201 } },
    }],
  });
  reconstruction.addRow({ kind: "recorded", stream: "left", frameSeq: 5, tNs: "301000", logTimeNs: "309000" });
  reconstruction.addRow({ kind: "recorded", stream: "right", frameSeq: 7, tNs: "302000", logTimeNs: "310000" });
  expect(reconstruction.resolve()).toMatchObject({
    stereo: [{ run: 42, visit: 3, marker: 0, targetId: "strip", paired: true }],
    associations: [
      { stream: "left", frameSeq: 5, logTimeNs: "309000", reason: null },
      { stream: "right", frameSeq: 7, logTimeNs: "310000", reason: null },
    ],
  });
});
