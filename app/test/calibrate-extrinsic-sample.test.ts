// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// When three markers are a sample of Extrinsic, and the mirror voltage it is stored with.

import { describe, expect, it } from "vitest";
import { sampleFaultOf, sampleVolts, type MarkerSeen } from "@modules/calibrate-extrinsic/sample";

const centred: MarkerSeen = { seen: true, detectedAtNs: 100n, offset: { x: 0.006, y: -0.006 } }, off = { ...centred, offset: { x: 0.008, y: 0.008 } };
const markers = { L: centred, C: { ...centred, offset: { x: 0.4, y: 0.4 } }, R: centred };
const servo = (...limited: string[]) => ({ atLimit: (eye: string) => limited.includes(eye) });
const fault = (change: Partial<Parameters<typeof sampleFaultOf>[0]> = {}) => {
  const found = sampleFaultOf({ waiting: null, servo: servo(), markers, sinceNs: 0n, ...change });
  return found && `${found.code}: ${found.message}`;
};

describe("a sample", () => {
  it("is taken once both eyes hold their marker centred, wherever the wide camera sees its own", () => {
    expect(fault()).toBeNull();
    expect(fault({ sinceNs: 100n })).toBeNull();
  });

  it("names every marker that is not seen, or not since the move", () => {
    expect(fault({ markers: { ...markers, L: { ...centred, seen: false }, C: { ...centred, seen: false } } })).toBe("no_marker: No marker on L, C.");
    expect(fault({ sinceNs: 101n })).toMatch(/^no_marker: .*L, C, R/);
    expect(fault({ markers: { ...markers, R: { ...centred, detectedAtNs: null } }, sinceNs: 1n })).toMatch(/on R\./);
  });

  it("tells an eye at the end of its travel from one still turning", () => {
    const away = { ...markers, L: off, R: off };
    expect(fault({ markers: away })).toBe("not_settled: The marker is not centred on L, R.");
    expect(fault({ markers: away, servo: servo("R") })).toMatch(/^servo_at_limit: R cannot/);
    expect(fault({ servo: servo("L", "R") })).toBeNull();
  });

  it("is not looked for without the servo, and a halt comes first", () => {
    expect(fault({ servo: null })).toMatch(/^not_ready/);
    expect(fault({ markers: null })).toMatch(/^not_ready/);
    expect(fault({ servo: null, waiting: "The mirror output is off." })).toBe("halted: The mirror output is off.");
  });
});

it("a sample's voltage is the one at the middle of that eye's exposure, else the one now", () => {
  const at = (v: number) => ({ left: { x: v, y: 0 }, right: { x: v, y: 1 } });
  const voltsAt = (ns: bigint) => (ns === 5n ? at(1) : ns === 6n ? at(2) : null);
  expect(sampleVolts({ L: 5n, R: 6n }, voltsAt, at(9))).toEqual({ L: { x: 1, y: 0 }, R: { x: 2, y: 1 } });
  expect(sampleVolts({ L: null, R: 7n }, voltsAt, at(9))).toEqual({ L: { x: 9, y: 0 }, R: { x: 9, y: 1 } });
});
