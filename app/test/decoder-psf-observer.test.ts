import { afterEach, beforeEach, expect, it, vi, type Mock } from "vitest";
import type { EventEmitter } from "node:events";
import type { DecoderPsf } from "@lib/decoder-psf";
import { makeMat } from "@lib/mat";
import type { CheckerReadout } from "@lib/checker-decoder";
import { DecoderPsfObserver } from "@orchestrator/decoder-psf-observer";

const workers = vi.hoisted(() => [] as Array<EventEmitter & { postMessage: Mock }>);
vi.mock("node:worker_threads", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    Worker: class extends EventEmitter {
      postMessage = vi.fn();
      terminate = async () => 0;
      constructor() {
        super();
        workers.push(this);
      }
    },
  };
});

beforeEach(() => { workers.length = 0; });
afterEach(() => vi.restoreAllMocks());

function setup() {
  const clock = vi.spyOn(performance, "now");
  const observer = new DecoderPsfObserver("test-worker");
  const selectedCell = { row: 0, column: 0 };
  const secondCell = { row: 0, column: 1 };
  observer.setParams({ enabled: true, psf: true });
  const width = 64, height = 48;
  const sourceMat = makeMat(new Uint8Array(width * height), [height, width], 1);
  const copy = vi.fn(() => sourceMat.values());
  const mat = new Proxy(sourceMat, {
    get(target, key) {
      return key === Symbol.iterator ? copy : Reflect.get(target, key);
    },
  });
  function observe(seq: number, layoutId: number, now: number, ok = true) {
    clock.mockReturnValue(now);
    const readout: CheckerReadout = {
      ok,
      source: { contextId: "L-1", layoutId, seq, width, height, originX: 0, originY: 0 },
      cells: [selectedCell, secondCell].map(cell => ({ ...cell, center: { x: 12 + cell.column * 8, y: 20 }, polygon: [], peak: 255 })),
    };
    observer.observe({ L: { seq, mat } }, { L: readout });
    return readout.psf;
  }
  function reply(seq: number) {
    const axis = { radius: 1, samples: 3 };
    const tile = { x: axis, y: axis, pixels: new Float32Array(9), xProfile: new Float32Array(3), yProfile: new Float32Array(3) };
    const { focus } = workers[0].postMessage.mock.lastCall![0];
    workers[0].emit("message", { seq, ...focus, tile } satisfies DecoderPsf);
  }
  const focus = (cell: typeof selectedCell | null, requestId?: number) => {
    observer.setParams({ psfFocus: { L: cell ? { selectedCell: cell, requestId } : null } });
  };
  return { observer, selectedCell, secondCell, observe, reply, focus, copy };
}

it("keeps a sample within a Checker layout and discards a reply after the layout changes", () => {
  const { observer, observe, selectedCell, reply, focus } = setup();
  try {
    focus(selectedCell);
    expect(observe(1, 1, 0)).toBeUndefined();
    expect(observe(2, 1, 12)).toBeUndefined();
    reply(1);
    expect(observe(3, 1, 24)?.seq).toBe(1);

    expect(observe(4, 1, 130)?.seq).toBe(1);
    expect(observe(5, 2, 138)).toBeUndefined();
    reply(4);
    expect(observe(6, 2, 145)).toBeUndefined();
    expect(workers[0].postMessage).toHaveBeenCalledTimes(2);

    expect(observe(7, 2, 260)).toBeUndefined();
    reply(7);
    expect(observe(8, 2, 266)?.seq).toBe(7);
  } finally {
    observer.close();
  }
});

it("only copies a frame for the current valid hovered cell and clears old hover work", () => {
  const { observer, observe, selectedCell, secondCell, reply, focus, copy } = setup();
  try {
    expect(observe(1, 1, 0)).toBeUndefined();
    expect(workers).toHaveLength(0);
    expect(copy).not.toHaveBeenCalled();

    focus({ row: 7, column: 7 }, 1);
    expect(observe(2, 1, 10)).toBeUndefined();
    expect(workers).toHaveLength(0);
    expect(copy).not.toHaveBeenCalled();

    focus(selectedCell, 2);
    expect(observe(3, 1, 20)).toBeUndefined();
    expect(copy).toHaveBeenCalledTimes(1);
    reply(3);
    expect(observe(4, 1, 30)).toMatchObject({ seq: 3, selectedCell, requestId: 2 });

    // A hover change invalidates cached results before the next frame.
    focus(null);
    focus(selectedCell, 3);
    expect(observe(5, 1, 40)).toBeUndefined();
    expect(copy).toHaveBeenCalledTimes(1);
    expect(observe(6, 1, 150)).toBeUndefined();
    focus(secondCell, 4);
    reply(6);
    expect(observe(7, 1, 280)).toBeUndefined();
    reply(7);
    expect(observe(8, 1, 290)).toMatchObject({ seq: 7, selectedCell: secondCell, requestId: 4 });
    expect(copy).toHaveBeenCalledTimes(3);

    expect(observe(9, 1, 410)).toMatchObject({ seq: 7 });
    focus(null);
    reply(9);
    expect(observe(10, 1, 550)).toBeUndefined();
    expect(copy).toHaveBeenCalledTimes(4);
    expect(workers).toHaveLength(1);

    focus(secondCell, 5);
    expect(observe(11, 1, 560, false)).toBeUndefined();
    expect(copy).toHaveBeenCalledTimes(4);
    expect(observe(12, 1, 570)).toBeUndefined();
    reply(12);
    expect(observe(13, 1, 580)).toMatchObject({ seq: 12, selectedCell: secondCell, requestId: 5 });
  } finally {
    observer.close();
  }
});
