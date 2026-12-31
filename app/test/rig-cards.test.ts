import { describe, expect, it } from "vitest";
import type { ProbeCamera } from "@lib/orchestrator/probe";
import { rigCards } from "@lib/rig-cards";
import type { CameraCalibration, RigStatus } from "@lib/rig-status";

const camera = (serial: string, role: string): ProbeCamera => ({ vendor: "FLIR", model: "BFS", serial, role });
const L = camera("101", "L"), C = camera("102", "C"), R = camera("103", "R");
const status = (left: Partial<CameraCalibration> = {}, over: Partial<RigStatus> = {}): RigStatus => ({
  controller: { found: true, serial: "42" },
  seen: { serial: "42", at: "2026-12-29T10:00:00.000Z", firmware: "4.3.0", revision: 7, calibration: { state: "valid", role: null, reason: null } },
  cameras: { L: { record: { created: "2026-12-01T10:00:00.000Z", count: 12, computed: false }, stored: "same", ...left } }, ...over,
});
type Cards = ReturnType<typeof rigCards>;
const row = (cards: Cards, part: string, label: string) => cards.find((c) => c.part === part)!.rows.find((r) => r.label === label)!;
const found = (cards: Cards) => cards.map((c) => c.found);

it("nothing is missing before the probe looked", () => {
  expect(found(rigCards(null, null))).toEqual([null, null, null, null]);
  expect(found(rigCards([L, C], status()))).toEqual([false, true, true, true]);
  expect(found(rigCards([], status({}, { controller: { found: false, serial: null } })))).toEqual([false, false, false, false]);
});

it("has the same rows whatever is connected", () => {
  const labels = (cards: Cards) => cards.map((c) => c.rows.map((r) => r.label));
  expect(labels(rigCards([L, C, R], status()))).toEqual(labels(rigCards(null, null)));
});

it("marks everything of the controller but its port as last seen, with the date", () => {
  const cards = rigCards([L], status());
  expect(row(cards, "controller", "Serial").seen).toBeUndefined();
  for (const label of ["Firmware", "Store", "Calibration"])
    expect(row(cards, "controller", label)).toMatchObject({ seen: true, title: expect.stringContaining("Last seen 2026-12-29") });
  expect(row(cards, "L", "On controller")).toMatchObject({ value: "same", seen: true, state: "ok" });
  expect(row(rigCards([L], status({}, { controller: { found: false, serial: null } })), "controller", "Serial")).toMatchObject({ value: "42", seen: true });
});

it("claims nothing it has no source for", () => {
  const cards = rigCards([L], status({}, { seen: { serial: "42" } }));
  expect(row(cards, "controller", "Firmware")).toEqual({ label: "Firmware", value: "—" });
  expect(row(cards, "controller", "Calibration")).toEqual({ label: "Calibration", value: "—" });
});

it("warns of another record and of another camera", () => {
  expect(row(rigCards([L], status({ stored: "differs" })), "L", "On controller")).toMatchObject({ value: "differs", state: "warning" });
  expect(row(rigCards([L], status({ stored: 999 })), "L", "On controller")).toMatchObject({ value: "for 999", state: "warning" });
});
