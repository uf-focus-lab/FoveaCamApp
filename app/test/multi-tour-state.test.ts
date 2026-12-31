// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { describe, expect, it } from "vitest";
import { idleRolling, type RollingTelemetry } from "@modules/multi-fovea/contract";
import { TOUR_HALTED, TOUR_STOPPED, TOUR_WAITING } from "@modules/multi-fovea/planner/refusal";
import { tourState, type TourInputs } from "@modules/multi-fovea/tour-state";

const state = (rolling: Partial<RollingTelemetry>, inputs: Partial<TourInputs> = {}) => tourState({
  rolling: { ...idleRolling(), available: true, ...rolling }, ready: true, refused: "", held: false, cameraFaults: [], stalls: [], ...inputs });

describe("tour button", () => {
  it("stays Stop while a tour runs, whatever is wrong", () => {
    const wrong = [{}, { cameraFaults: ["Left camera failed: gone"] }, { stalls: ["No exposures"] }];
    for (const inputs of wrong)
      expect(state({ phase: "running" }, inputs).button).toEqual({ icon: "stop", running: true, title: "Stop tour", action: "stop" });
    expect(state({ phase: "running", fault: TOUR_STOPPED }).button.action).toBe("stop");
  });

  it("marks a failed camera as a fault with its device error, and a stall as degraded", () => {
    const failed = { cameraFaults: ["Left camera failed: gone"], stalls: ["No exposures"] };
    expect(state({ phase: "running" }, failed).mark).toEqual({ state: "fault", title: "Left camera failed: gone · No exposures" });
    expect(state({ phase: "running" }, { stalls: ["No exposures"] }).mark).toEqual({ state: "warning", icon: "hourglass", title: "No exposures" });
    expect(state({ phase: "running", fault: TOUR_STOPPED }).mark?.state).toBe("fault");
    expect(state({ phase: "running", fault: "Accel" }).mark?.state).toBe("fault");
    expect(state({ phase: "idle" }, { refused: "No target" }).mark).toEqual({ state: "fault", title: "No target" });
    expect(state({ phase: "running" }).mark).toBeUndefined();
    expect(state({ phase: "idle" }, failed)).toMatchObject({ button: { icon: "play", action: "play" }, mark: { state: "fault" } });
  });

  it("offers no press without a tour to act on, and names why", () => {
    expect(state({ phase: "fault", error: "Planner lost" })).toEqual({
      button: { icon: "play", title: "Tour unavailable" }, mark: { state: "fault", title: "Planner lost" } });
    expect(state({ phase: "stopping" }).button).toMatchObject({ pending: true, icon: "stop" });
    expect(state({}, { ready: false }).button).toMatchObject({ pending: true, icon: "play" });
  });

  it("says that the output ended the tour, whoever stopped it", () => {
    for (const inputs of [{}, { held: true }, { refused: "The mirror output is switched off." }]) {
      expect(state({ phase: "idle", fault: TOUR_HALTED }, inputs)).toEqual({
        button: { icon: "play", title: "Start tour", action: "play" },
        mark: { state: "fault", title: "The mirror output went off · switch it on, then Start tour" } });
      expect(state({ phase: "idle", fault: TOUR_WAITING }, inputs).mark).toEqual({ state: "decide", title: "Waiting since the output went off · Start tour" });
    }
  });

  it("keeps an old error quiet once the operator stopped the tour", () => {
    expect(state({ phase: "idle", error: "Refused" }).mark).toEqual({ state: "warning", title: "Refused" });
    expect(state({ phase: "idle", error: "Refused" }, { held: true }).mark).toBeUndefined();
  });
});
