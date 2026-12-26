// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Checker readouts on their way from the decoder to a page. spec: docs/spec/application/mirror-link.md#checker-delivery
import { beforeAll, describe, expect, it } from "vitest";
import { isReactive, isReadonly, reactive, readonly, shallowRef } from "vue";
import type { CheckerReadout } from "../lib/checker-decoder";
import { checkerCells, checkerOutline, createCheckerPacker, createCheckerUnpacker } from "../lib/checker-transport";
import { mirrorLink } from "../modules/mirror-link/contract";
import { createCheckerReader } from "../orchestrator/checker-kernel";
import { CreditedDelivery } from "../orchestrator/credited-stream";
import { summarizeAgentEvent } from "../orchestrator/agent-event-summary";
import { rigChecker } from "./helpers/rig-checker";

let readout: CheckerReadout;
beforeAll(() => {
  const { image, count } = rigChecker();
  readout = createCheckerReader().read(image, { contextId: "L/a", trajectory: { scanAxis: { x: 0, y: 1 } } },
    { originX: 0, originY: 0, seq: 1, seqExact: "1" });
  expect(readout.ok).toBe(true);
  expect(readout.cells).toHaveLength(count);
  expect(count).toBeGreaterThan(1500);
});
const across = (values: Record<string, unknown>) => {
  const transfer: ArrayBuffer[] = [];
  return createCheckerUnpacker()(structuredClone(createCheckerPacker()(values, transfer), { transfer })) as { L: CheckerReadout; R: null };
};

describe("checker readouts between threads", () => {
  it("arrive exact, leave the sender's cells alone and pass on without unpacking", () => {
    const received = across({ L: readout, R: null });
    expect(received).toEqual({ L: readout, R: null });
    expect(across(received).L).toEqual(readout);
    expect(checkerCells(received.L)).toBe(readout.cells.length);
    expect(checkerOutline(received.L)).toBe(checkerOutline(readout));
  });

  it("are read by a view without a proxy per cell", () => {
    const telemetry = readonly(reactive({ checker: shallowRef(across({ L: readout, R: null })) }));
    const { cells } = telemetry.checker.L;
    expect(isReactive(cells[0]) || isReadonly(cells[0])).toBe(false);
  });

  it("reach a page one at a time, the latest of each eye, and none after the decoder went off", () => {
    const received: Record<string, CheckerReadout | null>[] = [];
    let id = 0;
    const delivery = new CreditedDelivery<string>(mirrorLink.streams.checker, (_, next, wire) => {
      id = next;
      received.push(createCheckerUnpacker()(structuredClone(wire) as Record<string, unknown>) as never);
    }, message => { throw new Error(message); });
    delivery.subscribe("page", { L: null, R: null });
    for (let seq = 2; seq < 100; seq++) delivery.offer("page", { [seq % 2 ? "R" : "L"]: { ...readout, source: { ...readout.source, seq } } });
    expect(received).toHaveLength(1);
    delivery.acknowledge("page", id, false);
    expect(received).toHaveLength(2);
    expect([received[1]!.L!.source.seq, received[1]!.R!.source.seq]).toEqual([98, 99]);
    delivery.offer("page", { L: readout, R: readout });
    delivery.offer("page", { L: null, R: null });
    delivery.acknowledge("page", id, false);
    delivery.acknowledge("page", id, false);
    expect(received).toHaveLength(3);
    expect(received[2]).toEqual({ L: null, R: null });
  });

  it("enter the event log as a count of cells", () => {
    const { L } = across({ L: readout, R: null });
    expect(summarizeAgentEvent({ session: "mirror-link", event: { kind: "telemetry", patch: { checker: { L, R: null } } } }))
      .toMatchObject({ event: { patch: { checker: { L: { ok: true, cells: readout.cells.length }, R: null } } } });
  });
});
