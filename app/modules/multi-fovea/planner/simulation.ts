// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// MIT license.

import { DEFAULT_VISIT_SCAN } from "./scan";
import { VisitLoop, type VisitRig, type VisitTurn } from "./loop";
import { TargetPredictor } from "./prediction";
import { TargetRoster, type TargetDefinition } from "./targets";

export function demoRig(): VisitRig {
  const camera = {
    minPulseUs: 10, maxPulseUs: 100_000, maxFps: 100, readoutUs: 10_000,
    overlap: true, guardUs: 0,
  };
  return {
    runOriginUs: 0, entryUs: 6_000, exitUs: 2_000, preparationUs: 0, directHandoff: true,
    cameras: { L: { ...camera }, R: { ...camera } },
    initial: { left: { x: 0, y: 0 }, right: { x: 0, y: 0 } },
    motion: {
      baselineMm: 200, shiftRad: 0,
      A2V: {
        L: ({ x, y }) => ({ x: 210 * x + 800 * x ** 3, y: 200 * y }),
        R: ({ x, y }) => ({ x: 190 * x, y: 210 * y + 600 * y ** 3 }),
      },
      voltageLimit: 170, maxSlewVoltsPerMs: 30, maxSamples: 2048, toleranceVolts: 0.003,
    },
  };
}

type Support = Extract<TargetDefinition["location"], { kind: "track" }>;

function supportAngle({ roi }: Support, timeS: number) {
  const x = roi.x + roi.width / 2 - 720;
  const y = roi.y + roi.height / 2 - 540;
  return {
    x: Math.atan(x / 1800) + 0.025 * Math.sin(timeS * 2),
    y: Math.atan(y / 1800) + 0.01 * Math.sin(timeS * 3),
  };
}

export function demoTargets(allFixed = false): TargetDefinition[] {
  function support(x: number, y: number, offsetX: number): TargetDefinition["location"] {
    const location: Support = {
      kind: "track", roi: { x: x - 32, y: y - 32, width: 64, height: 64 },
      aimOffset: { x: offsetX, y: 0 }, maxAgeUs: 150_000, maxSpeedRadS: 0.5,
    };
    if (!allFixed) return location;
    const center = supportAngle(location, 0);
    return { kind: "fixed", angle: { x: center.x + offsetX, y: center.y } };
  }
  return [
    {
      id: "A", label: "Object", enabled: true, eyes: "stereo", distanceMm: 5_000,
      location: support(570, 510, 0), program: { kind: "object", exposureUs: 2_000 },
    },
    {
      id: "B", label: "1D ring", enabled: true, eyes: "L", distanceMm: 8_000,
      location: { kind: "fixed", angle: { x: 0, y: 0.03 } },
      program: {
        kind: "ring",
        profile: structuredClone(DEFAULT_VISIT_SCAN),
      },
    },
    {
      id: "C", label: "2D strip", enabled: true, eyes: "R", distanceMm: 10_000,
      location: support(850, 570, 0.01),
      program: {
        kind: "strip",
        profile: { ...structuredClone(DEFAULT_VISIT_SCAN), scan_mode: "linear" },
      },
    },
  ];
}

type SimulationRig = VisitRig & { observe?: typeof supportAngle };

export class SimulationClock {
  private readonly loop: VisitLoop;
  private nowUs: number;
  private plannedInPass = false;

  constructor(private readonly rig: SimulationRig, targets: readonly TargetDefinition[]) {
    this.nowUs = rig.runOriginUs;
    this.loop = new VisitLoop(new TargetRoster(), new TargetPredictor(), rig);
    this.sync(targets);
  }

  sync(targets: readonly TargetDefinition[]) {
    const { roster, predictor } = this.loop;
    const before = roster.list();
    roster.sync(targets);
    for (const target of before) {
      if (roster.get(target.id)?.generation !== target.generation) predictor.remove(target.id);
    }
  }

  private frameAt(timeUs: number) {
    return Math.floor((timeUs - this.rig.runOriginUs + 0.5) * 30 / 1e6);
  }

  private frameTime(frame: number) {
    return this.rig.runOriginUs + Math.round(frame * 1e6 / 30);
  }

  private observeAt = (planAtUs: number) => {
    this.nowUs = planAtUs;
    const latest = this.frameAt(planAtUs);
    for (const target of this.loop.roster.list()) {
      if (!target.enabled || target.location.kind !== "track") continue;
      // Include pre-roll even when a newly seeded target shares the previous visit's wide frame.
      for (const frame of [latest - 1, latest]) {
        this.loop.predictor.observe(target, {
          generation: target.generation, status: "tracked", frameId: "wide:" + frame, noiseRad: 0,
          atUs: this.frameTime(frame), center: (this.rig.observe ?? supportAngle)(target.location, frame / 30),
        });
      }
    }
  };

  next(): VisitTurn | null {
    const turn = this.loop.next(this.nowUs, this.observeAt);
    if (!turn) return null;
    if (turn.kind === "planned") {
      this.plannedInPass = true;
      const nextUs = this.rig.directHandoff
        ? turn.schedule.startUs + turn.motion.handoff.tOffsetUs : turn.schedule.endUs;
      this.nowUs = Math.max(turn.schedule.startUs, nextUs - this.rig.preparationUs);
    }
    if (this.loop.nextPass !== turn.pass) {
      if (!this.plannedInPass) this.nowUs = this.frameTime(this.frameAt(this.nowUs) + 1);
      this.plannedInPass = false;
    }
    return turn;
  }
}

export function runSimulation(rig: SimulationRig, targets: readonly TargetDefinition[], passes: number): VisitTurn[] {
  const clock = new SimulationClock(rig, targets);
  const count = targets.filter(t => t.enabled).length;
  if (!Number.isSafeInteger(passes) || passes < 0 || passes * count > 1_000) {
    throw new Error("Simulation needs whole passes with at most 1000 visits");
  }
  const turns: VisitTurn[] = [];
  for (let i = 0; i < passes * count; i++) {
    const turn = clock.next();
    if (!turn) break;
    turns.push(turn);
  }
  return turns;
}
