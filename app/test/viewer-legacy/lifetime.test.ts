import { expect, it } from "vitest";
import { VisitLifetime } from "@src/viewer/legacy/visit-lifetime";

it("maps legacy roster receipt times onto the frame clock using recorded notices", () => {
  const lifetime = new VisitLifetime();
  const A = { id: "A", enabled: true, eyes: "stereo" };
  lifetime.add({ kind: "checkpoint", receivedNs: "1000", targets: [A] });
  lifetime.add({ kind: "recorded", receivedNs: "1150", logTimeNs: "50" });
  lifetime.add({ kind: "roster", receivedNs: "1200", targets: [] });
  lifetime.add({ kind: "roster", receivedNs: "1300", targets: [A] });
  lifetime.add({ kind: "recorded", receivedNs: "1330", logTimeNs: "230" });
  expect(lifetime.intervals("A", "left", 0n, 500n)).toEqual([
    { startNs: 0n, endNs: 100n, disabled: false },
    { startNs: 200n, endNs: 501n, disabled: false },
  ]);
});

it("leaves frame coverage as the fallback when a roster change has no time", () => {
  const lifetime = new VisitLifetime();
  lifetime.add({ kind: "checkpoint", targets: [{ id: "A" }] });
  lifetime.add({ kind: "roster", targets: [] });
  expect(lifetime.intervals("A", "left", 0n, 500n)).toBeUndefined();
});
