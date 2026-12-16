import { expect, it, vi } from "vitest";
import type { CheckerReadout } from "@lib/checker-decoder";
import { makeMat } from "@lib/mat";
import { createCheckerPsf } from "@orchestrator/checker-kernel";

const measure = vi.hoisted(() => vi.fn());
vi.mock("@lib/decoder-psf", async (original) => ({
  ...(await original<typeof import("@lib/decoder-psf")>()),
  prepareDecoderPsf: () => measure,
}));

const axis = { radius: 1, samples: 3 };
const tile = { x: axis, y: axis, pixels: new Float32Array(9), xProfile: new Float32Array(3), yProfile: new Float32Array(3) };

function setup() {
  let now = 0;
  const psf = createCheckerPsf(() => now);
  const selectedCell = { row: 0, column: 0 };
  const secondCell = { row: 0, column: 1 };
  const active = () => true;
  psf.setParams({ enabled: true, psf: true }, active);
  const width = 64, height = 48;
  const mat = makeMat(new Uint8Array(width * height), [height, width], 1);
  measure.mockReset().mockReturnValue({ tile });
  function observe(seq: number, layoutId: number, at: number, ok = true) {
    now = at;
    const readout: CheckerReadout = {
      ok,
      source: { contextId: "L-1", layoutId, seq, width, height, originX: 0, originY: 0 },
      cells: [selectedCell, secondCell].map(cell => ({ ...cell, center: { x: 12 + cell.column * 8, y: 20 }, polygon: [], peak: 255 })),
    };
    psf.attach("L", { seq, mat }, readout);
    return readout.psf;
  }
  const focus = (cell: typeof selectedCell | null, requestId?: number) =>
    psf.setParams({ psfFocus: { L: cell ? { selectedCell: cell, requestId } : null } }, active);
  return { psf, selectedCell, secondCell, observe, focus };
}

it("measures the hovered cell inline at most every 125 ms and reuses the sample within a layout", () => {
  const { observe, selectedCell, focus } = setup();
  focus(selectedCell);
  expect(observe(1, 1, 0)).toMatchObject({ seq: 1, selectedCell });
  expect(observe(2, 1, 12)?.seq).toBe(1);
  expect(observe(3, 1, 130)?.seq).toBe(3);
  expect(observe(4, 2, 138)?.seq).toBe(4);
  expect(measure).toHaveBeenCalledTimes(3);
});

it("only measures a valid hovered cell and drops the sample when the hover changes", () => {
  const { observe, selectedCell, secondCell, focus } = setup();
  expect(observe(1, 1, 0)).toBeUndefined();
  focus({ row: 7, column: 7 }, 1);
  expect(observe(2, 1, 10)).toBeUndefined();
  expect(measure).not.toHaveBeenCalled();

  focus(selectedCell, 2);
  expect(observe(3, 1, 20)).toMatchObject({ seq: 3, selectedCell, requestId: 2 });
  focus(secondCell, 3);
  expect(observe(4, 1, 30)).toMatchObject({ seq: 4, selectedCell: secondCell, requestId: 3 });
  expect(observe(5, 1, 40, false)).toBeUndefined();
  focus(null);
  expect(observe(6, 1, 400)).toBeUndefined();
  expect(measure).toHaveBeenCalledTimes(2);
});

it("a failing measurement leaves the readout intact and backs off", () => {
  const { observe, selectedCell, focus } = setup();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  focus(selectedCell);
  measure.mockImplementationOnce(() => { throw new Error("bad tile"); });
  expect(observe(1, 1, 0)).toBeUndefined();
  expect(observe(2, 1, 500)).toBeUndefined();
  expect(observe(3, 1, 1001)?.seq).toBe(3);
  expect(warn).toHaveBeenCalledOnce();
  warn.mockRestore();
});

it("disabling the PSF clears every eye", () => {
  const { psf, observe, selectedCell, focus } = setup();
  focus(selectedCell);
  expect(observe(1, 1, 0)?.seq).toBe(1);
  psf.setParams({ psf: false }, () => true);
  expect(observe(2, 1, 500)).toBeUndefined();
});
