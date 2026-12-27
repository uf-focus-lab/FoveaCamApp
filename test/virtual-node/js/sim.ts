import { start, world } from "./clock.mjs";
export { sleep, waitUntil, withTimeout } from "../../../core/test/support/sim.ts";
export type Cam = "C" | "L" | "R";

start();
export const simulatorPath = () => "virtual";

/** The controller of this process's world. */
export class Sim {
  async pty() { return "virtual"; }
  async ctl(cmd: string) {
    const [verb, cam, ...rest] = cmd.split(" ");
    if (verb !== "strobe") throw new Error(`the virtual controller has no "${cmd}"`);
    world.strobe("CLR".indexOf(cam), ...(rest[0] === "off" ? [] : [rest[0], rest[1], rest[2] ?? 0].map(Number)));
  }
  async behind() { return { worst: 0, mean: 0, withheld: 0 }; }
  async quit() { return 0; }
}
