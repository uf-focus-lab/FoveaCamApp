// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The tour's scan shapes against the ones the motion planner is tested with
// on the firmware simulator (core/test): no app test flies the real planner,
// so the shapes are pinned to the core tests' own literals.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MAX_TRACK_AGE_US } from "@modules/multi-fovea/planner/defaults";
import { rigTargets } from "./helpers/rig-targets";
import { TargetRoster, type TargetDefinition } from "@modules/multi-fovea/planner/targets";
import { targetVisit, type VisitContext } from "@modules/multi-fovea/planner/visits";

const CORE_LINE_TESTS = [
  "../../core/test/90-motion-line-tour-sim.ts",
  "../../core/test/92-motion-tracked-line-sim.ts",
  "../../core/test/support/rig-tracked-tour.ts",
];

/** Each one-row raster literal of a core test, its constant fields. */
function coreLines(path: string) {
  const source = readFileSync(new URL(path, import.meta.url), "utf8");
  const literals = [...source.matchAll(/\{ kind: "raster", rows: (\d+), rowUs: [^,]+, blankUs: (\d+), flybackUs: (\d+), ampXRad: .+?, ampYRad: (\d+)/g)];
  return {
    shapes: literals.map(([, rows, blankUs, flybackUs, ampYRad]) =>
      ({ rows: +rows, blankUs: +blankUs, flybackUs: +flybackUs, ampYRad: +ampYRad })),
    fastest: /fastest: true/.test(source),
  };
}

const tracked = { kind: "track", roi: { x: 300, y: 220, width: 40, height: 40 }, aimOffset: { x: 0, y: 0 },
  maxAgeUs: MAX_TRACK_AGE_US, maxSpeedRadS: 0.5 } as const;

function visitOf(definition: TargetDefinition) {
  const roster = new TargetRoster();
  roster.sync([definition]);
  const ctx: VisitContext = {
    originNs: 1_000_000_000n,
    aim: t => t.location.kind === "fixed" ? { kind: "angles", angle: t.location.angle, distanceMm: null } : { kind: "track", trackId: 7 },
  };
  return targetVisit(roster.get(definition.id)!, 1, ctx)!;
}

describe("tour shapes the planner is tested with", () => {
  const core = CORE_LINE_TESTS.map(coreLines);

  it("finds the core tests' one-row lines", () => {
    for (const { shapes, fastest } of core) {
      expect(shapes.length).toBeGreaterThan(0);
      expect(fastest).toBe(true);
    }
  });

  for (const definition of rigTargets()) {
    for (const location of ["fixed", "track"] as const) {
      it(`sends a ${location} ${definition.program.kind} as the planner flies it`, () => {
        const visit = visitOf(location === "fixed" ? definition : { ...definition, location: tracked });
        expect(visit.target).toEqual(location === "fixed" ? expect.objectContaining({ angles: expect.anything() }) : { track: 7 });
        if (definition.program.kind === "object") {
          expect(visit.shape).toBeUndefined();
          return;
        }
        const shape = visit.shape!;
        if (definition.program.kind === "ring") {
          expect(shape.kind).toBe("ring");
          expect(visit.fastest).toBeUndefined();
          return;
        }
        expect(shape.kind).toBe("raster");
        if (shape.kind !== "raster") return;
        for (const { shapes } of core)
          for (const tested of shapes)
            expect({ rows: shape.rows, blankUs: shape.blankUs, flybackUs: shape.flybackUs, ampYRad: shape.ampYRad }).toEqual(tested);
        expect(visit.fastest).toBe(true);
        expect(shape.rowUs).toBe(visit.codePeriodUs);
        expect(shape.ampXRad).toBeCloseTo(definition.program.profile.scan_amp * Math.PI / 180);
      });
    }
  }
});
