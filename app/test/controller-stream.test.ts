// Controller stream helpers:
// allocator capacity/reuse and host-side stream update suppression are pure
// logic, so test them without opening serial hardware.

import { describe, expect, it, vi } from "vitest";

vi.mock("serialport", () => ({
  SerialPort: { list: vi.fn(async () => []) },
}));

import {
  StreamUpdateGate,
} from "@orchestrator/controller";

describe("Controller stream helpers", () => {
  it("skips identical targets and enforces a per-stream minimum interval", () => {
    const gate = new StreamUpdateGate(
      { left: { x: 0, y: 0 }, right: { x: 0, y: 0 } },
      1,
      10,
    );

    expect(gate.accept({ left: { x: 0, y: 0 }, right: { x: 0, y: 0 } }, 12)).toBe(false);
    expect(gate.accept({ left: { x: 1, y: 0 }, right: { x: 0, y: 0 } }, 10.5)).toBe(false);
    expect(gate.accept({ left: { x: 1, y: 0 }, right: { x: 0, y: 0 } }, 11)).toBe(true);
    expect(gate.accept({ left: { x: 1, y: 0 }, right: { x: 0, y: 0 } }, 12)).toBe(false);
  });
});
