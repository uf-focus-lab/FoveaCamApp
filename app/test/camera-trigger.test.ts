// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Camera hardware-trigger config (spec disparity-scope §trigger-sync): both
// directions ride `lease.reconfigure()`, enable programs the trigger source
// + the strobe line, disable clears — driven with a fake lease (no native core).
// Defaults follow the V0.1 board (docs/spec/controller/rig.md §Cameras): trigger on
// camera Line3 (the BFS's input-only non-isolated line), ExposureActive strobe
// on camera Line2 (open-drain, active LOW at the Teensy), not inverted.

import { describe, expect, it, vi } from "vitest";
import {
  armTrigger,
  disarmTrigger,
  readTriggerConfig,
  runFree,
} from "@orchestrator/camera-trigger";
import type { CameraLease } from "@orchestrator/registry";

function makeFakeLease(
  opts: { triggerSourceOptions?: string[]; boolWriter?: boolean } = {},
) {
  /** Every write in call order: setFeature (`Name=value`), setTrigger
   *  (`setTrigger=src`) and setFeatureBool (`Name:bool=value`). */
  const writes: string[] = [];
  const features: Record<string, string> = {};
  const camera: Record<string, any> = {
    setTrigger: vi.fn((source: string) => {
      writes.push(`setTrigger=${source}`);
    }),
    clearTriggers: vi.fn(),
    setFeature: vi.fn((name: string, value: string) => {
      writes.push(`${name}=${value}`);
      features[name] = value;
    }),
    getFeature: vi.fn((name: string) => {
      if (!(name in features)) throw new Error(`[${name}] Not found`);
      return features[name];
    }),
    getFeatureBool: vi.fn((name: string) => {
      if (!(name in features)) throw new Error(`[${name}] Not found`);
      return features[name] === "true";
    }),
  };
  // The native binding's boolean setter (arv_camera_set_boolean). Omit it
  // (boolWriter: false) to model an older addon build without the method.
  if (opts.boolWriter !== false)
    camera.setFeatureBool = vi.fn((name: string, value: boolean) => {
      writes.push(`${name}:bool=${value}`);
      features[name] = String(value);
    });
  if (opts.triggerSourceOptions)
    camera.trigger_source_options = opts.triggerSourceOptions;
  const lease = {
    camera,
    reconfigure: vi.fn(async (mutate: () => void | Promise<void>) => {
      await mutate();
    }),
    release: vi.fn(),
  };
  return {
    lease: lease as unknown as CameraLease,
    raw: lease,
    camera,
    features,
    writes,
  };
}

/** The writes after `setTrigger` (the strobe-line block). */
const strobeWrites = (writes: string[]) =>
  writes.slice(writes.findIndex((w) => w.startsWith("setTrigger=")) + 1);

describe("armTrigger", () => {
  it("triggers on Line3 and programs the Line2 ExposureActive strobe through reconfigure", async () => {
    const { lease, raw, camera, writes } = makeFakeLease();
    const result = await armTrigger(lease);
    expect(raw.reconfigure).toHaveBeenCalledTimes(1);
    // setTrigger takes the SOURCE (arv_camera_set_trigger semantics — Aravis
    // sets TriggerMode/TriggerSelector itself). Passing "FrameStart" is wrong;
    // pin the source argument.
    expect(camera.setTrigger).toHaveBeenCalledTimes(1);
    expect(camera.setTrigger).toHaveBeenCalledWith("Line3");
    // The full GenICam sequence: the source (Line3 is input-only, so no
    // LineMode=Input write), then the strobe line LineSelector → LineMode →
    // LineSource → LineInverter=true (open-drain idles released, pulls LOW
    // while exposing: the firmware's active-LOW read).
    expect(writes).toEqual([
      "setTrigger=Line3",
      "LineSelector=Line2",
      "LineMode=Output",
      "LineSource=ExposureActive",
      "LineInverter:bool=true",
    ]);
    expect(result).toEqual({ lineInverter: null });
    expect(camera.clearTriggers).not.toHaveBeenCalled();
  });

  it("selects the strobe line BEFORE its line-scoped writes (LineMode/LineSource/LineInverter)", async () => {
    const { lease, writes } = makeFakeLease();
    await armTrigger(lease);
    expect(strobeWrites(writes)).toEqual([
      "LineSelector=Line2",
      "LineMode=Output",
      "LineSource=ExposureActive",
      "LineInverter:bool=true",
    ]);
  });

  it("forces LineMode=Input on a bidirectional (Line2) trigger line before selecting it", async () => {
    const { lease, writes } = makeFakeLease();
    await armTrigger(lease, { triggerSource: "Line2", lineSelector: "Line1" });
    expect(writes.slice(0, 3)).toEqual([
      "LineSelector=Line2",
      "LineMode=Input",
      "setTrigger=Line2",
    ]);
  });

  it("writes LineInverter through the boolean setter, never the string one", async () => {
    const { lease, camera } = makeFakeLease();
    await armTrigger(lease);
    expect(camera.setFeatureBool).toHaveBeenCalledTimes(1);
    expect(camera.setFeatureBool).toHaveBeenCalledWith("LineInverter", true);
    expect(camera.setFeature).not.toHaveBeenCalledWith("LineInverter", expect.anything());
  });

  it("writes LineInverter=false through the boolean setter when asked", async () => {
    const { lease, camera } = makeFakeLease();
    await armTrigger(lease, { lineInverter: false });
    expect(camera.setFeatureBool).toHaveBeenCalledWith("LineInverter", false);
    expect(camera.setFeature).not.toHaveBeenCalledWith("LineInverter", expect.anything());
  });

  it("falls back to the string setter on a binding without setFeatureBool", async () => {
    const { lease, writes } = makeFakeLease({ boolWriter: false });
    const result = await armTrigger(lease);
    expect(writes.at(-1)).toBe("LineInverter=true");
    expect(result).toEqual({ lineInverter: null });
  });

  it("reports (does not throw) a failed boolean LineInverter write", async () => {
    const { lease, camera } = makeFakeLease();
    camera.setFeatureBool.mockImplementation(() => {
      throw new Error("[LineInverter] Not writable\nmore");
    });
    const result = await armTrigger(lease);
    expect(result.lineInverter).toBe("[LineInverter] Not writable");
    expect(camera.setTrigger).toHaveBeenCalledWith("Line3");
  });

  it("reports (does not throw) a LineInverter write the string fallback cannot do", async () => {
    const { lease, camera } = makeFakeLease({ boolWriter: false });
    const base = camera.setFeature.getMockImplementation()!;
    camera.setFeature.mockImplementation((name: string, value: string) => {
      if (name === "LineInverter")
        throw new Error("[LineInverter:ArvGcBoolean] Not a ArvGcString\nmore");
      base(name, value);
    });
    const result = await armTrigger(lease);
    expect(result.lineInverter).toBe("[LineInverter:ArvGcBoolean] Not a ArvGcString");
    expect(camera.setTrigger).toHaveBeenCalledWith("Line3");
  });

  it("keeps the opto pair selectable as a bench fallback (inverter is the caller's call)", async () => {
    const { lease, camera, writes } = makeFakeLease();
    await armTrigger(lease, {
      triggerSource: "Line0",
      lineSelector: "Line1",
      lineInverter: false,
    });
    expect(camera.setTrigger).toHaveBeenCalledWith("Line0");
    // Line0/Line1 are fixed-direction opto lines: no LineMode=Input write on
    // the trigger side.
    expect(writes).toEqual([
      "setTrigger=Line0",
      "LineSelector=Line1",
      "LineMode=Output",
      "LineSource=ExposureActive",
      "LineInverter:bool=false",
    ]);
  });

  it("refuses one line as both trigger and strobe", async () => {
    const { lease, raw } = makeFakeLease();
    await expect(
      armTrigger(lease, { triggerSource: "Line2", lineSelector: "Line2" }),
    ).rejects.toThrow("both Line2");
    expect(raw.reconfigure).not.toHaveBeenCalled();
  });

  it("refuses a source missing from trigger_source_options, naming the offered list", async () => {
    const { lease, camera } = makeFakeLease({
      triggerSourceOptions: ["Line0", "Software"],
    });
    await expect(armTrigger(lease)).rejects.toThrow(
      "TriggerSource 'Line3' not offered by this camera (options: Line0, Software)",
    );
    expect(camera.setTrigger).not.toHaveBeenCalled();
    expect(camera.setFeature).not.toHaveBeenCalled();
  });

  it("accepts a source the camera offers", async () => {
    const { lease, camera } = makeFakeLease({
      triggerSourceOptions: ["Line0", "Line2", "Line3", "Software"],
    });
    await armTrigger(lease);
    expect(camera.setTrigger).toHaveBeenCalledWith("Line3");
  });

  it("propagates a feature-write failure (caller reverts + surfaces it)", async () => {
    const { lease, camera } = makeFakeLease();
    camera.setTrigger.mockImplementation(() => {
      throw new Error("TriggerMode not writable");
    });
    await expect(armTrigger(lease)).rejects.toThrow(
      "TriggerMode not writable",
    );
  });
});

describe("a software source", () => {
  it("uses the Software source and still programs the Line2 strobe", async () => {
    const { lease, camera, writes } = makeFakeLease();
    await armTrigger(lease, { triggerSource: "Software" });
    expect(camera.setTrigger).toHaveBeenCalledWith("Software");
    // No line to force to Input for a software source.
    expect(writes).toEqual([
      "setTrigger=Software",
      "LineSelector=Line2",
      "LineMode=Output",
      "LineSource=ExposureActive",
      "LineInverter:bool=true",
    ]);
  });
});

describe("runFree", () => {
  const armed = { TriggerSelector: "FrameStart", TriggerMode: "On", TriggerOverlap: "ReadOut", ExposureMode: "TriggerWidth" };
  function rigCamera(features: Record<string, string>, failing: string[] = []) {
    const read = (name: string) => {
      if (failing.includes(name)) throw new Error(`[${name}] USB3Vision read_memory error (access-denied)`);
      if (!(name in features)) throw new Error(`[Aravis] arv_camera_get_string: [${name}] Not found`);
      return features[name]!;
    };
    return { features, serial: "CAM", getFeature: read, setFeature: (name: string, value: string) => { read(name); features[name] = value; },
      setExposureMode: (mode: string) => { features.ExposureMode = mode; return true; }, clearTriggers: () => { features.TriggerMode = "Off"; } } as unknown as CameraLease["camera"] & { features: Record<string, string> };
  }

  it("frees an armed camera", () => {
    const camera = rigCamera({ ...armed });
    runFree(camera);
    expect(camera.features).toEqual({ TriggerSelector: "FrameStart", TriggerMode: "Off", TriggerOverlap: "Off", ExposureMode: "Timed" });
  });

  it("asks nothing of a camera without trigger features", () => {
    expect(() => runFree(rigCamera({}))).not.toThrow();
  });

  it.each(Object.keys(armed).filter((name) => name !== "TriggerOverlap"))("names a camera whose %s cannot be read", (name) => {
    expect(() => runFree(rigCamera({ ...armed }, [name]))).toThrow(new RegExp(`^Camera CAM does not run free: .*${name} is not \\w+ \\(.*access-denied`));
  });
});

describe("disarmTrigger", () => {
  it("clears triggers through reconfigure (back to free-run)", async () => {
    const { lease, raw, camera } = makeFakeLease();
    await disarmTrigger(lease);
    expect(raw.reconfigure).toHaveBeenCalledTimes(1);
    expect(camera.clearTriggers).toHaveBeenCalledTimes(1);
    expect(camera.setTrigger).not.toHaveBeenCalled();
  });

  it("tries twice, and only then says why", async () => {
    const { lease, camera } = makeFakeLease();
    camera.clearTriggers.mockImplementationOnce(() => { throw new Error("busy"); });
    await expect(disarmTrigger(lease)).resolves.toBeUndefined();
    camera.clearTriggers.mockImplementation(() => { throw new Error("gone"); });
    await expect(disarmTrigger(lease)).rejects.toThrow("gone");
    expect(camera.clearTriggers).toHaveBeenCalledTimes(4);
  });
});

describe("readTriggerConfig", () => {
  it("snapshots LineInverter alongside the line config, per-node errors isolated", async () => {
    const { lease } = makeFakeLease();
    await armTrigger(lease);
    const snap = readTriggerConfig(lease);
    expect(snap.LineSelector).toBe("Line2");
    expect(snap.LineSource).toBe("ExposureActive");
    expect(snap.LineInverter).toBe("true"); // via getFeatureBool, stringified
    // A node the fake never wrote reads as an error string, not a throw.
    expect(snap.TriggerActivation).toMatch(/^<error: /);
  });
});

describe("strobe lines after triggering", () => {
  /** A camera whose Line nodes are indexed by `LineSelector`. */
  function lineCamera(serial: string, line2: { mode: string; source: string; inverted: boolean }) {
    const lines: Record<string, Record<string, string>> = {
      Line2: { LineMode: line2.mode, LineSource: line2.source, LineInverter: String(line2.inverted) },
      Line3: { LineMode: "Input", LineSource: "Off", LineInverter: "false" },
    };
    const global: Record<string, string> = { LineSelector: "Line3" };
    const node = (name: string) => name.startsWith("Line") && name !== "LineSelector" ? lines[global.LineSelector] : global;
    const camera = {
      serial,
      setTrigger: vi.fn(),
      clearTriggers: vi.fn(),
      setFeature: (name: string, value: string) => { node(name)[name] = value; },
      getFeature: (name: string) => node(name)[name],
      getFeatureBool: (name: string) => node(name)[name] === "true",
      setFeatureBool: (name: string, value: boolean) => { node(name)[name] = String(value); },
    };
    const lease = { camera, reconfigure: async (mutate: () => void) => mutate(), release: vi.fn() } as unknown as CameraLease;
    return { lease, lines, global };
  }

  it("puts Line2 back as it was free-running when the trigger is disabled", async () => {
    const left = lineCamera("left", { mode: "Input", source: "Off", inverted: false });
    const right = lineCamera("right", { mode: "Output", source: "ExposureActive", inverted: true });
    for (const { lease } of [left, right]) await armTrigger(lease);
    expect(left.lines.Line2).toEqual({ LineMode: "Output", LineSource: "ExposureActive", LineInverter: "true" });
    for (const { lease } of [left, right]) await disarmTrigger(lease);
    expect(left.lines.Line2).toEqual({ LineMode: "Input", LineSource: "Off", LineInverter: "false" });
    expect(right.lines.Line2).toEqual({ LineMode: "Output", LineSource: "ExposureActive", LineInverter: "true" });
    expect(left.global.LineSelector).toBe("Line3");
  });

  it("keeps the record of a line that did not go back", async () => {
    const { lease, lines } = lineCamera("locked", { mode: "Input", source: "Off", inverted: false });
    await armTrigger(lease);
    const { setFeature } = lease.camera;
    lease.camera.setFeature = (name, value) => { if (name === "LineMode") throw new Error("locked"); setFeature(name, value); };
    await expect(disarmTrigger(lease)).rejects.toThrow("Strobe lines not restored: Line2 LineMode: locked");
    lease.camera.setFeature = setFeature;
    await disarmTrigger(lease);
    expect(lines.Line2.LineMode).toBe("Input");
  });

  it("remembers the free-run lines for the crash path until they are restored", async () => {
    const { keepTriggerLines, restoreTriggerLines } = await import("@orchestrator/camera-trigger");
    const kept = new Map<string, unknown>();
    keepTriggerLines({ remember: (serial, snapshot) => kept.set(serial, snapshot), forget: serial => kept.delete(serial) });
    try {
      const left = lineCamera("left-crash", { mode: "Input", source: "Off", inverted: false });
      await armTrigger(left.lease);
      const snapshot = kept.get("left-crash") as Parameters<typeof restoreTriggerLines>[1];
      expect(snapshot.lines.Line2).toEqual({ mode: "Input", source: "Off", inverted: false });
      // A new process opening the stranded camera.
      expect(restoreTriggerLines(left.lease.camera, snapshot)).toEqual([]);
      expect(left.lines.Line2.LineMode).toBe("Input");
      await disarmTrigger(left.lease);
      expect(kept.has("left-crash")).toBe(false);
    } finally {
      keepTriggerLines({ remember() {}, forget() {} });
    }
  });
});
