// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// support/sim.ts on the virtual core: the same helpers, and the simulator's
// control lines as verbs of the world.
import { world } from "../../../core/test/support/world.ts";
import { start } from "./clock.mjs";
export { sleep, waitUntil, withTimeout } from "../../../core/test/support/sim.ts";
export type Cam = "C" | "L" | "R";

start();
export const block = world.burn;
export const simulatorPath = () => "virtual";

/** The controller of this process's world. */
export class Sim {
  async pty() { return "virtual"; }
  async ctl(line: string) {
    const [verb, cam, ...rest] = line.split(" ") as [string, Cam, ...string[]];
    const [a, b, c = 0] = rest.map(Number);
    if (verb === "strobe") world.camera(cam, { strobe: rest[0] === "off" ? null : { riseUs: a, fallUs: b, jitterUs: c } });
    else if (verb === "readout") world.camera(cam, { readoutUs: a });
    else throw new Error(`the virtual controller has no "${line}"`);
  }
  async behind() { return { worst: 0, mean: 0, withheld: 0 }; }
  async quit() { return 0; }
}
