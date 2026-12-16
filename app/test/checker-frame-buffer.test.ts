import { describe, expect, it } from "vitest";
import { makeMat } from "@lib/mat";
import type { CheckerReadout } from "@lib/checker-decoder";
import { CheckerFrameBuffer } from "@orchestrator/checker-frame-buffer";

const readout = (seq: number, ok = true): CheckerReadout => ({
  ok, cells: [], source: {
    contextId: "check", layoutId: 7, width: 1, height: 1, originX: 0, originY: 0,
    seq, seqExact: String(seq),
  },
});

describe("checker exact-frame retention", () => {
  it("holds the decoded bytes even when the next destination is torn", () => {
    const slot = new CheckerFrameBuffer(Uint8Array.of(7, 8, 9, 255));
    slot.hold({ mat: makeMat(slot.destination, [1, 1], 4), seq: 1 }, readout(1));

    // The native seqlock check can fail AFTER some of these bytes were written.
    slot.destination.set([100, 101]);
    const held = slot.capture("R", "check", "1")!;
    expect([...held.pixels]).toEqual([7, 8, 9, 255]);
    expect(held.readout.source.seqExact).toBe("1");
    expect(slot.capture("R", "wrong-context", "1")).toBeNull();
    expect(slot.capture("R", "check", "2")).toBeNull();

    // A fresh frame invalidates the old candidate, even if detection fails.
    slot.clear();
    slot.hold({ mat: makeMat(slot.destination, [1, 1], 4), seq: 2 }, readout(2, false));
    expect(slot.capture("R", "check", "1")).toBeNull();
    expect(slot.capture("R", "check")).toBeNull();
    expect([...held.pixels]).toEqual([7, 8, 9, 255]);
  });

  it("pairs sampled frame bytes with their retained geometry during buffer rotation", () => {
    const cells = [{
      row: 3, column: 8, center: { x: 2, y: 2 }, peak: 22,
      polygon: [{ x: 1, y: 1 }, { x: 3, y: 1 }, { x: 3, y: 3 }, { x: 1, y: 3 }],
    }];
    const pixels = Uint8Array.from({ length: 25 }, (_, i) => 10 * Math.floor(i / 5) + i % 5);
    const slot = new CheckerFrameBuffer(pixels);
    const hold = (seq: number) => slot.hold({
      mat: makeMat(slot.destination, [5, 5], 1),
      seq, seqExact: String(seq), systemTimestampExact: "123456789",
    }, {
      ok: true, cells, source: { ...readout(seq).source, width: 5, height: 5 },
    });
    hold(5);
    const frozen = slot.capture("L", "check", "5")!;

    // Rotate through the worker's next raster and overwrite its old input.
    slot.destination.fill(100);
    hold(6);
    slot.destination.fill(200);
    expect(frozen).toMatchObject({ role: "L", channels: 1, systemTimestampExact: "123456789",
      readout: { cells, source: { seqExact: "5", layoutId: 7, width: 5, height: 5 } },
    });
    expect(frozen.pixels[12]).toBe(22);
  });
});
