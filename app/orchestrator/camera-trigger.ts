// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Camera hardware-trigger mode config (docs/spec/application/disparity-scope.md
// §trigger-sync): flips a leased camera between free-run and
// FrameStart-triggered capture. Pure over the `CameraLease` seam, so it
// unit-tests with a fake lease (camera-trigger.test.ts).

import type { CameraLease } from "./registry.js";
import { errorLine } from "@lib/util/errors";

/** Measured readout allowance for the calibrated rig's fovea sensor mode. */
export const FOVEA_READOUT_US = 8_250;

export function hasMeasuredFoveaReadout(camera: CameraLease["camera"]): boolean {
  return camera.model === "Blackfly S BFS-U3-16S2C" &&
    (camera.serial === "24044020" || camera.serial === "24155467") &&
    camera.pixel_format === "BayerRG12p" &&
    camera.getFeatureInt("Width") === 1440 && camera.getFeatureInt("Height") === 1080;
}

/** The camera's trigger input and strobe output, as the V0.1 board cables them
 *  (docs/spec/controller/rig.md §Cameras, `firmware/include/Board.h`):
 *
 *  - Line3 (FLIR BFS: non-isolated INPUT-ONLY line, high 2.6..3.6 V, pin 1), which the
 *    Teensy drives at 3.3 V (`Board::camera[n].trigger`). It is also the camera's 8-24 V
 *    VAUX power input; never power a camera through its GPIO cable on this rig.
 *  - Line2 (non-isolated bidirectional, pin 3), an ExposureActive output. It is OPEN DRAIN:
 *    with `LineInverter=true` it idles released (the Teensy's INPUT_PULLUP pin,
 *    `Board::camera[n].strobe`) and pulls LOW while exposing, matching
 *    `Board::STROBE_ACTIVE_LEVEL = LOW`; an unplugged or unprogrammed line reads released
 *    and fails as a clean strobe timeout. `false` makes an idle line read as a permanent exposure. */
const TRIGGER_LINE = "Line3", STROBE_LINE = "Line2";

/** What {@link armTrigger} could not program, for the caller's
 *  diagnostics. `lineInverter` is the first error line of a failed
 *  `LineInverter` write (null = written). */
export type HardwareTriggerResult = { lineInverter: string | null };

/** A line's direction and output signal as the camera had them free-running. */
export type LineState = { mode: string; source: string; inverted: boolean };
export type TriggerLineSnapshot = { selector: string; lines: Record<string, LineState> };

/** Keeps the free-run line states past a crash; the registry puts them back
 *  when it next opens the camera. */
export type TriggerLineMemory = {
  remember(serial: string, snapshot: TriggerLineSnapshot): void;
  forget(serial: string): void;
};

const freeRunLines = new Map<string, TriggerLineSnapshot>();
let lineMemory: TriggerLineMemory = { remember() {}, forget() {} };

export function keepTriggerLines(memory: TriggerLineMemory): void {
  lineMemory = memory;
}

function readStrobeLine(camera: CameraLease["camera"]): TriggerLineSnapshot | null {
  try {
    const selector = camera.getFeature("LineSelector");
    try {
      camera.setFeature("LineSelector", STROBE_LINE);
      return { selector, lines: { [STROBE_LINE]: { mode: camera.getFeature("LineMode"), source: camera.getFeature("LineSource"),
        inverted: camera.getFeatureBool("LineInverter") } } };
    } finally {
      camera.setFeature("LineSelector", selector);
    }
  } catch {
    return null;
  }
}

/** Writes the line states back; returns what could not be written. */
export function restoreTriggerLines(camera: CameraLease["camera"], snapshot: TriggerLineSnapshot): string[] {
  const failures: string[] = [];
  const write = (what: string, fn: () => void) => {
    try { fn(); } catch (e) { failures.push(`${what}: ${errorLine(e)}`); }
  };
  for (const [line, state] of Object.entries(snapshot.lines)) {
    write(`${line} select`, () => camera.setFeature("LineSelector", line));
    // Source and polarity are writable while the line is still an output.
    write(`${line} LineSource`, () => camera.setFeature("LineSource", state.source));
    write(`${line} LineInverter`, () => camera.setFeatureBool("LineInverter", state.inverted));
    write(`${line} LineMode`, () => camera.setFeature("LineMode", state.mode));
  }
  write("LineSelector", () => camera.setFeature("LineSelector", snapshot.selector));
  return failures;
}

/** Drops the free-run line states of a camera its owner restored itself. */
export function forgetTriggerLines(serial: string): void {
  freeRunLines.delete(serial);
  try { lineMemory.forget(serial); } catch { /* best effort */ }
}

/** False when the camera lacks the feature; any other failed read throws. */
function hasFeature(camera: CameraLease["camera"], name: string): boolean {
  try {
    camera.getFeature(name);
    return true;
  } catch (e) {
    if (errorLine(e).endsWith(`[${name}] Not found`)) return false;
    throw e;
  }
}

/** Puts a camera into free run whatever it was left in. Throws, naming the camera, what still
 *  differs or could not be read; a feature the camera lacks needs nothing. */
export function runFree(camera: CameraLease["camera"]): void {
  const is = (name: string, value: string) => camera.getFeature(name) === value;
  const refused: string[] = [];
  const put = (name: string, value: string, write: () => void) => {
    let why = "";
    try {
      if (!hasFeature(camera, name)) return;
      write();
    } catch (e) {
      why = ` (${errorLine(e)})`;
    }
    try {
      if (is(name, value)) return;
    } catch (e) {
      why ||= ` (${errorLine(e)})`;
    }
    refused.push(`${name} is not ${value}${why}`);
  };
  put("TriggerSelector", "FrameStart", () => { if (!is("TriggerSelector", "FrameStart")) camera.setFeature("TriggerSelector", "FrameStart"); });
  // Blackfly S rejects TriggerMode=Off while ExposureMode is TriggerWidth, and offers
  // TriggerOverlap=Off only while a trigger is armed.
  put("ExposureMode", "Timed", () => { if (!is("ExposureMode", "Timed") && !camera.setExposureMode("Timed")) camera.setFeature("ExposureMode", "Timed"); });
  let armed = false;
  try { armed = is("TriggerMode", "On"); } catch { /* the last write names it */ }
  if (armed) put("TriggerOverlap", "Off", () => camera.setFeature("TriggerOverlap", "Off"));
  put("TriggerMode", "Off", () => camera.clearTriggers());
  if (refused.length) throw new Error(`Camera ${camera.serial} does not run free: ${refused.join(", ")}`);
}

/**
 * Switches `lease`'s camera to triggers from `source`: the board's trigger line, or
 * "Software" for `camera.softwareTrigger()`. The strobe line reports its exposures either way.
 *
 * `setTrigger` wraps `arv_camera_set_trigger(source)`: Aravis itself sets TriggerMode=On,
 * TriggerSelector=FrameStart and TriggerActivation=RisingEdge. A source the camera does not
 * offer is refused up front with the offered list. A refused `LineInverter` is returned, not
 * thrown. Runs through `lease.reconfigure()`, so pipe consumers ride the transient.
 * After a throw too, {@link disarmTrigger} brings the camera back.
 */
export async function armTrigger(
  lease: CameraLease,
  source: "Line3" | "Software" = TRIGGER_LINE,
): Promise<HardwareTriggerResult> {
  const result: HardwareTriggerResult = { lineInverter: null };
  await lease.reconfigure(() => {
    const { camera } = lease;
    let offered: unknown;
    try {
      offered = camera.trigger_source_options;
    } catch {
      offered = undefined; // unreadable list: setTrigger is the judge
    }
    if (Array.isArray(offered) && offered.length > 0 && !offered.includes(source))
      throw new Error(
        `TriggerSource '${source}' not offered by this camera (options: ${offered.join(", ")})`,
      );
    if (!freeRunLines.has(camera.serial)) {
      const snapshot = readStrobeLine(camera);
      if (snapshot) {
        freeRunLines.set(camera.serial, snapshot);
        try { lineMemory.remember(camera.serial, snapshot); } catch { /* best effort */ }
      }
    }
    camera.setTrigger(source);
    camera.setFeature("LineSelector", STROBE_LINE);
    camera.setFeature("LineMode", "Output");
    camera.setFeature("LineSource", "ExposureActive");
    try {
      camera.setFeatureBool("LineInverter", true);
    } catch (e) {
      result.lineInverter = errorLine(e);
    }
  });
  return result;
}

/** The trigger is off, but the strobe line is not as it was free-running. */
export class StrobeLinesError extends Error {}

/** Reverts {@link armTrigger}: free run, matching every other (non-synced) camera, with
 *  the lines as they were free-running. Tries twice; the lines stay recorded until they are back. */
export async function disarmTrigger(lease: CameraLease): Promise<void> {
  const disarm = () => lease.reconfigure(() => {
    const { camera } = lease;
    camera.clearTriggers();
    const snapshot = freeRunLines.get(camera.serial);
    if (!snapshot) return;
    const failures = restoreTriggerLines(camera, snapshot);
    if (failures.length) throw new StrobeLinesError(`Strobe lines not restored: ${failures.join(", ")}`);
    forgetTriggerLines(camera.serial);
  });
  await disarm().catch(disarm);
}

/** GenICam nodes whose live values name the trigger-sync freeze cause. */
const TRIGGER_CONFIG_FEATURES = [
  "TriggerMode",
  "TriggerSelector",
  "TriggerSource",
  "TriggerActivation",
  "TriggerOverlap",
  "LineSelector",
  "LineMode",
  "LineSource",
  "LineInverter", // IBoolean: read through getFeatureBool

  "ExposureMode",
  "ExposureAuto",
] as const;

/** Best-effort snapshot of a leased camera's trigger/strobe/exposure GenICam
 *  state for diagnostic spans — no reconfigure, reads only. Every node is read
 *  independently; a node the model lacks stores `<error: …>` for that key
 *  instead of failing the whole snapshot. */
export function readTriggerConfig(lease: CameraLease): Record<string, string> {
  const { camera } = lease;
  const out: Record<string, string> = {};
  const probe = (key: string, read: () => string): void => {
    try {
      out[key] = read();
    } catch (e) {
      const line = (e instanceof Error ? e.message : String(e)).split("\n", 1)[0];
      out[key] = `<error: ${line}>`;
    }
  };
  for (const name of TRIGGER_CONFIG_FEATURES)
    probe(name, () =>
      name === "LineInverter"
        ? String(camera.getFeatureBool(name))
        : camera.getFeature(name),
    );
  probe("trigger_source", () => camera.trigger_source);
  probe("trigger_source_options", () => camera.trigger_source_options.join(", "));
  return out;
}
