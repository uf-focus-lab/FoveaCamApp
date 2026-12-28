// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// What keeps a rig calibration from starting, in which order; that no calibration write
// runs beside a run or another write; and the evidence a run leaves.

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { createEvidenceLog } from "@modules/calibrate-rig/evidence";
import { createCalibrationWrites, rigBlock, startBlock } from "@modules/calibrate-rig/start-block";

type Start = Parameters<typeof startBlock>[0];
const HALTED = { kind: "halted", text: "halted", title: "The mirror output is switched off." } as unknown as Start["motion_status"];

it("names the first part of the rig that is missing", () => {
  const all = { cameras: false, controller: false, lens: false, aimable: false }, codes = [];
  for (const part of ["cameras", "controller", "lens", "aimable"] as const) {
    codes.push(rigBlock(all)?.code);
    all[part] = true;
  }
  expect(codes).toEqual(["no_cameras", "no_controller", "no_lens", "not_ready"]);
  expect(rigBlock(all)).toBeNull();
});

it("refuses to start for a run, the rig, the display, a halt and the platform, in that order", () => {
  const ready: Start = { rig: null, display: true, platform: { state: "none", name: "", reason: "" }, motion_status: null, running: false };
  const all: Start = { rig: { code: "no_lens", message: "" }, display: false, platform: { state: "unavailable", name: "Table", reason: "cooling" }, motion_status: HALTED, running: true };
  const codes = [];
  for (const part of ["running", "rig", "display", "motion_status", "platform"] as const) {
    codes.push(startBlock(all)?.code);
    Object.assign(all, { [part]: ready[part] });
  }
  expect(codes).toEqual(["busy", "no_lens", "no_display", "halted", "unavailable"]);
  expect(startBlock(all)).toBeNull();
  const platform = (state: string) => startBlock({ ...ready, platform: { state, name: "Table", reason: "why" } as Start["platform"] });
  expect(platform("ready")).toBeNull();
  expect(platform("unavailable")).toEqual({ code: "unavailable", message: "Table: why" });
  expect(platform("ambiguous")).toEqual({ code: "ambiguous_platform", message: "why" });
});

describe("a calibration write", () => {
  const setup = () => {
    const t = { running: false, changed: vi.fn(), ended: vi.fn(async () => {}) };
    return Object.assign(t, { writes: createCalibrationWrites({ running: () => t.running, changed: t.changed, ended: t.ended }) });
  };
  const gated = () => Promise.withResolvers<void>();

  it("does not begin beside a run or another write", async () => {
    const t = setup(), write = vi.fn(async () => {}), gate = gated();
    t.running = true;
    await expect(t.writes.run(write)).rejects.toMatchObject({ code: "busy" });
    t.running = false;
    const first = t.writes.run(() => gate.promise);
    expect(t.writes.active).toBe(true);
    expect(t.changed).toHaveBeenCalledOnce();
    await expect(t.writes.run(write)).rejects.toMatchObject({ code: "busy" });
    expect(write).not.toHaveBeenCalled();
    gate.resolve();
    await first;
    expect(t.writes.active).toBe(false);
    await t.writes.run(write);
    expect(write).toHaveBeenCalledOnce();
  });

  it("that fails tells its caller, frees the next one and looks up what is saved", async () => {
    const t = setup();
    await expect(t.writes.run(async () => { throw new Error("disk full"); })).rejects.toThrow("disk full");
    expect([t.writes.active, t.ended.mock.calls.length]).toEqual([false, 1]);
    await t.writes.settled();
  });

  it("is waited for by a closing app", async () => {
    const t = setup(), gate = gated();
    await t.writes.settled();
    const write = t.writes.run(() => gate.promise), closed = vi.fn();
    const closing = t.writes.settled().then(closed);
    await new Promise(resolve => setTimeout(resolve));
    expect(closed).not.toHaveBeenCalled();
    gate.resolve();
    await Promise.all([write, closing]);
  });
});

it("a run's evidence is one line per result, in order", async () => {
  const folder = mkdtempSync(join(tmpdir(), "rig-evidence-"));
  try {
    const log = createEvidenceLog(join(folder, "run"));
    const lines = Array.from({ length: 20 }, (_, i) => ({ kind: "picture", i, pad: "x".repeat(i % 2 ? 5_000 : 1) }));
    for (const line of lines) log.write(line as never);
    await log.close();
    const read = () => gunzipSync(readFileSync(log.path)).toString().trim().split("\n").map(line => JSON.parse(line));
    expect(read()).toEqual(lines);
    expect(log.bytes).toBe(readFileSync(log.path).length);
  } finally {
    rmSync(folder, { recursive: true });
  }
});
