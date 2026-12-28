// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// The platform sequences of Extrinsic: which failed move skips a point, which ends
// an arm or the grid, and that no move is longer than a step or past a limit.

import { describe, expect, it, vi } from "vitest";
import { ConnectorError } from "@lib/connector/types";
import type { PlatformAngles, PlatformSequence } from "@modules/calibrate-extrinsic/contract";
import { createPlatformSequence } from "@modules/calibrate-extrinsic/platform-sequence";
import { sequenceBlocks, serpentine, steps, stepsWithin } from "@modules/calibrate-extrinsic/sequence-plan";
import { fakeConnectors } from "./helpers/fake-connectors";

const HOME = { pan: 0, tilt: 0 };
const at = ({ pan, tilt }: PlatformAngles) => `${pan},${tilt}`;

describe("the plan", () => {
  it("walks rows of constant tilt to and fro; one column or row lies in the middle", () => {
    const box = { pan: [-2, 2], tilt: [0, 4] } as const;
    expect(serpentine(box as never, 3, 2).map(at)).toEqual(["-2,0", "0,0", "2,0", "2,4", "0,4", "-2,4"]);
    expect(serpentine(box as never, 1, 1)).toEqual([{ pan: 0, tilt: 2 }]);
  });

  it("splits a way into moves of at most a step on either axis, the target exactly last", () => {
    const way = steps({ pan: 0, tilt: 0 }, { pan: 2.5, tilt: -1 }, 1);
    expect(way).toHaveLength(3);
    expect(way.at(-1)).toEqual({ pan: 2.5, tilt: -1 });
    expect(way[0]!.pan).toBeCloseTo(2.5 / 3, 12);
    expect(steps(HOME, HOME, 1)).toEqual([HOME]);
    // 0.3 / 0.1 is a little less than 3, and 0.7 / 0.1 a little less than 7.
    expect(steps(HOME, { pan: 0.3, tilt: 0 }, 0.1)).toHaveLength(3);
    expect([stepsWithin(0.3, 0.1), stepsWithin(0.7, 0.1), stepsWithin(0.95, 0.1)]).toEqual([3, 7, 9]);
  });

  it("names the first thing that keeps a command from running", () => {
    const idle = { phase: "idle", box: { pan: [0, 0], tilt: [0, 0] } } as const, free = { ready: true, halted: false, step: "CAL", sequence: idle } as never as Parameters<typeof sequenceBlocks>[0];
    const codes = (change: object) => { const b = sequenceBlocks({ ...free, ...change }); return [b.capture, b.findLimits, b.runZigzag].map(block => block?.code ?? null); };
    expect(codes({})).toEqual([null, null, null]);
    expect(codes({ sequence: { ...idle, box: null } })).toEqual([null, null, "no_box"]);
    expect(codes({ halted: true, sequence: { ...idle, box: null } })).toEqual([null, "halted", "halted"]);
    expect(codes({ halted: true, sequence: { ...idle, phase: "zigzag" } })).toEqual(["busy", "busy", "busy"]);
    expect(codes({ ready: false, sequence: { ...idle, phase: "zigzag" } })).toEqual(["not_ready", "not_ready", "not_ready"]);
    expect(codes({ step: "FIN" })).toEqual(["not_ready", "not_ready", "not_ready"]);
  });
});

const fault = (code: string) => new ConnectorError(code, `It ended: ${code}.`);

/** A platform that goes where it is told, until `move` or `settle` fails there. */
function rig({ limits = null as unknown, move = (_to: PlatformAngles): unknown => undefined, settle = (_at: PlatformAngles): void => {}, blocked = null as null | "halted" } = {}) {
  const moves: PlatformAngles[] = [], captures: PlatformAngles[] = [], stop = vi.fn();
  let stands = HOME, status!: PlatformSequence;
  const hooks = { move, settle };
  const table = {
    moveTo: async (to: PlatformAngles) => { await hooks.move(to); moves.push(stands = to); },
    stop,
    ...(limits !== null && { limits: () => limits }),
  };
  const accessories = fakeConnectors({ table });
  const sequence = createPlatformSequence({
    connectors: () => accessories.connectors,
    blocked: () => blocked && { code: blocked, message: "" },
    settle: async () => hooks.settle(stands),
    capture: async () => { captures.push(stands); },
    publish: next => { status = next; },
  });
  return { sequence, accessories, table, moves, captures, stop, hooks, get status() { return status; } };
}

describe("findLimits", () => {
  it("ends an arm where an eye loses its marker, and at the platform's own limits", async () => {
    const r = rig({ limits: { pan: [-10, 10], tilt: [-1, 10] }, settle: ({ pan, tilt }) => { if (pan > 3 || pan < -2 || tilt > 3) throw fault("no_marker"); } });
    expect(await r.sequence.findLimits({})).toEqual({ pan: [-2, 3], tilt: [-1, 3] });
    expect(r.moves.at(-1)).toEqual(HOME);
    expect(r.moves.every(({ tilt }) => tilt >= -1)).toBe(true);
    expect(r.status).toMatchObject({ phase: "idle", box: { pan: [-2, 3], tilt: [-1, 3] }, lastFault: { code: "no_marker" } });
    expect(r.stop).not.toHaveBeenCalled();
  });

  it("reaches a limit that is a whole number of steps", async () => {
    const r = rig({ limits: { pan: [-0.3, 0.3], tilt: [-0.7, 0.7] } });
    expect(await r.sequence.findLimits({ step: 0.1 })).toEqual({ pan: [-0.3, 0.3], tilt: [-0.7, 0.7] });
  });

  it("takes a move refused with `limit` for the end of an arm, and any other for its own end", async () => {
    let code = "limit";
    const r = rig({ limits: { pan: [-3, 3], tilt: [-3, 3] }, move: ({ pan }) => { if (pan > 2) throw fault(code); } });
    expect(await r.sequence.findLimits({})).toEqual({ pan: [-3, 2], tilt: [-3, 3] });
    code = "cancelled";
    r.moves.length = 0;
    await expect(r.sequence.findLimits({})).rejects.toMatchObject({ code });
    expect(r.moves).toEqual([HOME, { pan: 1, tilt: 0 }, { pan: 2, tilt: 0 }]);
    expect(r.status).toMatchObject({ phase: "idle", box: null, lastFault: { code } });
    expect(r.stop).toHaveBeenCalledOnce();
  });
});

describe("runZigzag", () => {
  async function boxed(options: Parameters<typeof rig>[0] = {}) {
    const r = rig({ limits: { pan: [-1, 1], tilt: [-1, 1] }, ...options });
    await r.sequence.findLimits({});
    r.moves.length = 0;
    return r;
  }

  it("captures every point, in moves of at most a step from the middle", async () => {
    const r = await boxed();
    expect(await r.sequence.runZigzag({ cols: 3, rows: 2 })).toEqual({ captured: 6, skipped: [] });
    expect(r.captures.map(at)).toEqual(["-1,-1", "0,-1", "1,-1", "1,1", "0,1", "-1,1"]);
    r.moves.slice(1).forEach((to, i) => expect(Math.max(Math.abs(to.pan - r.moves[i]!.pan), Math.abs(to.tilt - r.moves[i]!.tilt))).toBeLessThanOrEqual(1));
    expect(r.moves[0]).toEqual(HOME);
  });

  it("skips a point where the marker is lost, and goes on from the middle", async () => {
    const r = await boxed();
    r.hooks.settle = ({ pan, tilt }) => { if (pan === 0 && tilt === 1) throw fault("no_marker"); };
    expect(await r.sequence.runZigzag({ cols: 3, rows: 2 })).toMatchObject({ captured: 5, skipped: [{ index: 5, pan: 0, tilt: 1, fault: { code: "no_marker" } }] });
    expect(r.status.grid!.points.map(p => p.state)).toEqual(["sampled", "sampled", "sampled", "sampled", "skipped", "sampled"]);
    expect(at(r.moves[r.moves.findIndex(to => at(to) === "0,1") + 1]!)).toBe("0,0");
    expect(r.stop).not.toHaveBeenCalled();
  });

  it.each(["cancelled", "stopped", "stalled", "timeout", "no_ack", "limit"])("ends at a move that fails with %s, the points left not skipped", async code => {
    const r = await boxed();
    r.hooks.move = () => { if (r.captures.length === 2) throw fault(code); };
    await expect(r.sequence.runZigzag({ cols: 3, rows: 3 })).rejects.toMatchObject({ code });
    expect(r.captures).toHaveLength(2);
    expect(r.status.grid!.points.map(p => p.state)).toEqual(["sampled", "sampled", ...Array(7).fill("pending")]);
    expect(r.status).toMatchObject({ phase: "idle", lastFault: { code } });
    expect(r.stop).toHaveBeenCalledOnce();
  });

  it("ends with peer_gone when the platform leaves", async () => {
    const r = await boxed();
    r.hooks.move = () => { if (r.captures.length === 2) return new Promise(() => r.accessories.leave("table")); };
    await expect(r.sequence.runZigzag({ cols: 2, rows: 2 })).rejects.toMatchObject({ code: "peer_gone" });
    expect(r.captures).toHaveLength(2);
  });

  it("ends when it is stopped, halts the platform and can run again", async () => {
    const r = await boxed();
    r.hooks.move = () => { if (r.captures.length === 1) return new Promise(() => {}); };
    const running = r.sequence.runZigzag({ cols: 3, rows: 3 }).catch(error => error);
    await vi.waitFor(() => expect(r.captures).toHaveLength(1));
    expect(r.sequence.active).toBe(true);
    await r.sequence.stop("The mirror output is off.", "halted");
    expect(await running).toMatchObject({ code: "halted" });
    expect(r.sequence.active).toBe(false);
    expect(r.stop).toHaveBeenCalledOnce();
    r.hooks.move = () => {};
    expect(await r.sequence.runZigzag({ cols: 1, rows: 1 })).toEqual({ captured: 1, skipped: [] });
  });

  it("ends with the caller that asked for it", async () => {
    const r = await boxed(), caller = new AbortController();
    r.hooks.settle = () => { if (r.captures.length === 1) caller.abort(fault("cancelled")); };
    await expect(r.sequence.runZigzag({ cols: 3, rows: 1 }, { signal: caller.signal } as never)).rejects.toMatchObject({ code: "cancelled" });
  });
});

describe("refusals before a move", () => {
  it.each([[{ cols: 0, rows: 1 }], [{ cols: 1.5, rows: 1 }], [{ cols: 21, rows: 20 }], [{ cols: 1, rows: 1, step: 0 }], [{ cols: 1, rows: 1, step: 1e-7 }], [{ cols: 1, rows: 1, step: NaN }]])("names %j as invalid", (args) => {
    const r = rig();
    expect(() => r.sequence.runZigzag(args)).toThrow(expect.objectContaining({ code: "invalid_args" }));
    expect(r.moves).toEqual([]);
  });

  it("gives the caller's own reason, and needs exactly one platform", async () => {
    expect(() => rig({ blocked: "halted" }).sequence.findLimits({})).toThrow(expect.objectContaining({ code: "halted" }));
    const r = rig();
    r.accessories.join("other", r.table);
    await expect(r.sequence.findLimits({})).rejects.toMatchObject({ code: "ambiguous_platform" });
    r.accessories.leave("other");
    r.accessories.leave("table");
    await expect(r.sequence.findLimits({})).rejects.toMatchObject({ code: "no_platform" });
  });
});
