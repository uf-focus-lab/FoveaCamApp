// The platform of a calibration run: what it tells of its pose, its steps, its
// datum and itself, and what the run does when it does not tell.

import { describe, expect, it, vi } from "vitest";
import { ConnectorError } from "@lib/connector/types";
import { FULL_STEP } from "@lib/rig-model";
import { FREE_POSE_SIGMA, POSE_SIGMA, poseSigmaOf } from "@lib/rig-problem";
import { fullStepOf } from "@modules/calibrate-rig/carrier";
import { captureHarness, facing, recovered, type HarnessOptions } from "./helpers/capture-harness";
import { ACCESSORY, reckon } from "./helpers/simulated-rig";

const DEG = 180 / Math.PI;
const harness = (options: Partial<HarnessOptions> = {}) =>
  captureHarness({ painter: reckon, platform: true, accessory: ACCESSORY, placements: [facing(1500), facing(3000), facing(3000, true)], ...options });
type Run = ReturnType<typeof harness>;
const posesOf = ({ lines }: Run) => lines.filter(l => l.kind === "pose") as { asked: { pan: number; tilt: number }; reached?: { pan: number; tilt: number; pose: { roll: number } }; byHand?: boolean; platform: { zero: { roll: number } } }[];
const commandsOf = ({ lines }: Run) => lines.filter(l => l.role === "wide").map(l => l.command as number[]);
/** As the sequence's own test asks of every run. */
function expectRecovered(result: Awaited<ReturnType<Run["sequence"]["start"]>>, x: Float64Array) {
  const all = recovered(result.reading, x);
  for (const q of all) if (q.verdict === "pinned") expect(Math.abs(q.error), q.name).toBeLessThan(6 * q.sigma);
  return all.filter(q => q.verdict === "pinned").map(q => q.name);
}

describe("the platform's angles are a prior", () => {
  it("takes the pose it reached, roll and all", async () => {
    const h = harness(), result = await h.sequence.start({ side: 3 });
    expect(result).toMatchObject({ placements: 3, poses: 30, ended: null, faults: [], slipped: [] });
    expect(h.runs.at(-1)).toMatchObject({ platformId: ACCESSORY.id, platformNotes: [] });
    const poses = posesOf(h), commands = commandsOf(h);
    expect(Math.max(...poses.map(p => Math.abs(p.reached!.pan - p.asked.pan)))).toBeGreaterThan(0.1);
    poses.forEach(({ reached, platform }, i) => {
      expect(commands[i]![0]! * DEG).toBeCloseTo(reached!.pan, 9);
      expect(commands[i]![1]! * DEG).toBeCloseTo(reached!.tilt, 9);
      expect(commands[i]![2]! * DEG).toBeCloseTo((reached!.pose.roll - platform.zero.roll) * 360, 9);
    });
    expect(expectRecovered(result, h.x).length).toBeGreaterThan(25);
  }, 60_000);

  it("trusts them to a part of its own full step, never closer than to that of a 6:1 motor", () => {
    const step = (microsteps: number | null, perRev: number) => ({ counts: 0, perRev, microsteps });
    expect(fullStepOf([step(16, 19_200), step(16, 19_200), step(16, 19_200)])).toBeCloseTo(FULL_STEP, 12);
    expect(fullStepOf([step(16, 19_200), step(16, 9_600), step(16, 19_200)])).toBeCloseTo(2 * FULL_STEP, 12);
    for (const none of [undefined, [], [step(null, 19_200)], [step(16, 19_200), step(16, 0)]]) expect(fullStepOf(none)).toBeUndefined();
    expect(poseSigmaOf({ platform: true })).toBe(POSE_SIGMA);
    expect(poseSigmaOf({ platform: false, fullStep: 1 })).toBe(FREE_POSE_SIGMA);
    expect(poseSigmaOf({ platform: true, fullStep: 2 * FULL_STEP })).toEqual([0.6e-3, 0.6e-3, 0.6e-3, 0.05, 0.05, 0.05]);
    expect(poseSigmaOf({ platform: true, fullStep: FULL_STEP / 10 })).toEqual([0.3e-3, 0.3e-3, 0.3e-3, 0.05, 0.05, 0.05]);
  });

  it("names a roll that is not what it says", async () => {
    const h = harness();
    h.sim.rollFlipped = true;
    expect((await h.sequence.start({ side: 3 })).faults).toContain("platform_slip");
  }, 60_000);

  it("gives the solver the step it reports", async () => {
    const steps: (number | undefined)[] = [], solver = vi.fn((terms: { fullStep?: number }) => { steps.push(terms.fullStep); return { add: async () => null, solve: async () => { throw new ConnectorError("stopped", ""); }, close() {} }; });
    await harness({ accessory: { ...ACCESSORY, perRev: 9_600 }, solver: solver as never }).sequence.start({ placements: 1, side: 2 }).catch(() => {});
    expect(steps).toEqual([expect.closeTo(2 * FULL_STEP, 12)]);
  }, 30_000);

  it.each([
    ["does not know its microsteps", { accessory: { ...ACCESSORY, microsteps: null } }, ["snap_unsupported"]],
    ["is older", { accessory: undefined }, ["snap_unsupported", "unidentified"]],
  ])("goes as before when it %s", async (_, options, notes) => {
    const h = harness(options), result = await h.sequence.start({ side: 3 });
    expect(result).toMatchObject({ placements: 3, poses: 30, ended: null, faults: [], skipped: {} });
    expect(h.runs.at(-1)!.platformNotes).toEqual(notes);
    expect(h.sim.moves).toHaveLength(3 * (10 + 4 + 2));
    expect(posesOf(h).some(p => p.reached)).toBe(false);
    expect(commandsOf(h).every(c => c.length === 2)).toBe(true);
    expectRecovered(result, h.x);
  }, 60_000);
});

describe("one datum", () => {
  // A few degrees, about all three axes.
  const elsewhere: [number, number, number] = [2.3, -1.7, 1.1];
  it.each([["within a placement", 9, 12], ["between placements", 16, 10]])("counts for nothing once it changed %s", async (_, move, before) => {
    const h = harness();
    h.sim.settling = n => { if (n === move) h.sim.rehome(elsewhere); };
    const result = await h.sequence.start({ side: 3 });
    expect(result).toMatchObject({ placements: 3, ended: null });
    expect(result.poses).toBeGreaterThan(25);
    expect(result.faults).toEqual([]);
    expect(h.runs.at(-1)!.platformNotes).toEqual(["datum_changed"]);
    const byHand = posesOf(h).map(p => !!p.byHand), first = byHand.indexOf(true);
    expect(first).toBeLessThanOrEqual(before);
    expect(byHand.slice(first).every(Boolean)).toBe(true);
    const pinned = expectRecovered(result, h.x);
    for (const name of ["wide.f", "L.x", "L.z", "R.x", "R.z", "L.f", "R.f", "baseline"]) expect(pinned, name).toContain(name);
    expect(h.runs.some(r => r.preview && r.platformNotes.includes("datum_changed"))).toBe(true);
  }, 60_000);

  it("leaves out a pose when it cannot tell", async () => {
    const h = harness(), { invoke } = h.sim.fake.connectors;
    let asked = 0;
    h.sim.fake.connectors.invoke = async (name: string, ...rest: never[]) => {
      if (name === "platform.describe" && ++asked === 4) throw new ConnectorError("timeout", "No answer.");
      return await invoke(name, ...rest) as never;
    };
    expect(await h.sequence.start({ placements: 1, side: 2 })).toMatchObject({ poses: 4, skipped: { timeout: 1 }, ended: null });
  }, 30_000);
});

describe("who it is", () => {
  it("ends the run when another platform answers", async () => {
    const h = harness();
    h.sim.settling = n => { if (n === 8) h.sim.accessory = { ...ACCESSORY, id: "1209:beef/Other" }; };
    const result = await h.sequence.start({ side: 3 });
    expect(result.ended).toEqual({ code: "platform_changed", message: "platform was 1209:beef/PTZ and is now 1209:beef/Other." });
    expect(result.poses).toBeGreaterThan(1);
    expect(h.lines[0]).toMatchObject({ kind: "run", accessory: { id: ACCESSORY.id, datum: { count: 1, at: 1_000 } }, fullStep: expect.closeTo(FULL_STEP, 12) });
  }, 30_000);

  it("learns it later when the first question goes unanswered", async () => {
    const h = harness(), { invoke } = h.sim.fake.connectors;
    let asked = 0;
    h.sim.fake.connectors.invoke = async (name: string, ...rest: never[]) => {
      if (name === "platform.describe" && ++asked === 1) throw new ConnectorError("timeout", "No answer.");
      return await invoke(name, ...rest) as never;
    };
    expect(await h.sequence.start({ placements: 1, side: 2 })).toMatchObject({ poses: 5, ended: null });
    expect(h.runs.at(-1)).toMatchObject({ platformId: ACCESSORY.id, platformNotes: ["snap_unsupported"] });
  }, 30_000);

  it("runs with one that has no name", async () => {
    const h = harness({ accessory: { ...ACCESSORY, id: null } });
    expect(await h.sequence.start({ placements: 1, side: 2 })).toMatchObject({ poses: 5, ended: null });
    expect(h.runs.at(-1)).toMatchObject({ platformId: null, platformNotes: ["unidentified"] });
  }, 30_000);
});

describe("standstill", () => {
  it("looks only once the move has answered, and sends a superseded one again once", async () => {
    let moving = false, superseded = 0, again = -1;
    const h = harness({ before: () => expect(moving).toBe(false) });
    h.sim.settling = async n => {
      moving = true;
      await new Promise(resolve => setTimeout(resolve, 5));
      if ((n === 3 || n === 5) && again !== n) { superseded++; again = n; throw new ConnectorError("superseded", "A newer move replaced this one."); }
      moving = false;
    };
    expect(await h.sequence.start({ placements: 1, side: 2 })).toMatchObject({ poses: 5, skipped: {}, ended: null });
    expect(superseded).toBe(2);
    expect(h.runs.some(r => r.phase === "waiting")).toBe(false);
  }, 30_000);

  it.each([["on the way to a pose", 5], ["on the way home before a placement", 0], ["on the way home after it", 8]])("yields to another driver %s until the operator continues", async (_, taken) => {
    const h = harness();
    let driving = true, asked = 0;
    h.sim.settling = n => {
      if (n !== taken || !driving) return;
      asked++;
      throw new ConnectorError("superseded", "A newer move replaced this one.");
    };
    const run = h.sequence.start({ placements: 1, side: 2 });
    await vi.waitFor(() => expect(h.runs.at(-1)).toMatchObject({ phase: "waiting", next: "release_platform", lastFault: { code: "superseded" } }), { timeout: 20_000 });
    const { pose } = h.runs.at(-1)!;
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(asked).toBe(2);
    driving = false;
    h.sequence.nextPlacement();
    expect(await run).toMatchObject({ poses: 5, skipped: {}, ended: null });
    expect(h.runs.find((r, i) => h.runs[i - 1]?.next === "release_platform" && r.next === null)).toMatchObject({ phase: taken ? "capturing" : "showing", pose, lastFault: null });
  }, 30_000);

  it("ends a stopped run only once the platform stands still", async () => {
    const h = harness();
    let still = false;
    h.sim.fake.leave("platform");
    h.sim.fake.join("platform", {
      moveTo: () => new Promise(() => {}), limits: () => ({ pan: [-15, 15], tilt: [-8, 8] }), describe: () => ({ id: "a" }),
      stop: () => new Promise<void>(resolve => setTimeout(() => { still = true; resolve(); }, 60)),
    });
    const run = h.sequence.start({ placements: 1 }).catch(error => error);
    await vi.waitFor(() => expect(h.runs.at(-1)!.platformId).toBe("a"));
    await h.sequence.stop();
    expect(still).toBe(true);
    expect(await run).toMatchObject({ code: "stopped" });
  });
});
