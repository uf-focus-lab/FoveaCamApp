// The online drift helper on the solver's golden poses, offered one at a time.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parametersOf, type DriftParameter, type MatchSample } from "@lib/drift-solve";
import type { PointingDrift } from "@lib/pointing-drift";
import { createOnlineDrift, ONLINE_MAX_CHANGE } from "@orchestrator/drift-online";

type Case = { name: string; baselineMm: number; samples: MatchSample[]; truth: Record<"L" | "R", Required<PointingDrift>> };
const { cases } = JSON.parse(readFileSync(new URL("./fixtures/drift-solve.json", import.meta.url), "utf8")) as { cases: Case[] };
const named = (name: string) => cases.find(c => c.name === name)!;
const scene = named("0.5 to 20 m");
const poses = [...new Set(scene.samples.map(s => s.pose))].map(p => scene.samples.filter(s => s.pose === p));
/** The truth moved by a step in one tilt. */
const off = (y: number) => ({ L: { ...scene.truth.L, y: scene.truth.L.y + y }, R: scene.truth.R });

describe("online drift", () => {
  it("applies a small, pinned change once and then holds", () => {
    const online = createOnlineDrift({ baselineMm: scene.baselineMm, inForce: off(1.2e-3) });
    const decisions = poses.map(p => online.offer(p));
    const applied = decisions.flatMap((d, i) => (d.action === "apply" ? [{ ...d, i }] : []));
    expect(applied.length).toBeGreaterThanOrEqual(1);
    expect(applied[0]!.i).toBeGreaterThanOrEqual(5);
    expect(decisions.at(-1)).toMatchObject({ action: "hold", fault: null });
    expect(online.inForce.L!.y).toBeCloseTo(scene.truth.L.y, 3);
    // Vergence cannot be seen here, so it stays the difference that was in force.
    expect(parametersOf(online.inForce).vergence).toBeCloseTo(scene.truth.L.x - scene.truth.R.x, 12);
  });

  it("holds a drift that is already right", () => {
    const online = createOnlineDrift({ baselineMm: scene.baselineMm, inForce: scene.truth });
    expect(poses.map(p => online.offer(p).action)).not.toContain("apply");
  });

  it("names a change too large to make on its own", () => {
    const online = createOnlineDrift({ baselineMm: scene.baselineMm, inForce: off(4e-3) });
    const decisions = poses.map(p => online.offer(p));
    expect(decisions.map(d => d.action)).not.toContain("apply");
    expect(decisions.at(-1)).toMatchObject({ fault: { code: "drift_jump" } });
    expect(online.inForce).toEqual(off(4e-3));
  });

  it("many looks at one pose are not enough, unrelated matches are named, and a reset starts over", () => {
    const online = createOnlineDrift({ baselineMm: scene.baselineMm, inForce: off(1.2e-3) });
    for (let i = 0; i < 30; i++) expect(online.offer(poses[0]!)).toMatchObject({ action: "hold", fault: { code: "drift_unobservable" } });
    expect(online.offer([])).toMatchObject({ action: "hold" });
    online.reset(scene.truth);
    expect(online.offer([])).toEqual({ action: "hold", estimate: null, fault: expect.objectContaining({ code: "drift_unobservable" }) });
    const bad = named("unrelated matches"), junk = createOnlineDrift({ baselineMm: bad.baselineMm, inForce: { L: null, R: null } });
    let last = junk.offer([]);
    for (const p of new Set(bad.samples.map(s => s.pose))) last = junk.offer(bad.samples.filter(s => s.pose === p));
    expect(last).toMatchObject({ action: "hold", fault: { code: "matches_disagree" } });
  });

  it("lets no single apply exceed its limit", () => {
    for (const name of Object.keys(ONLINE_MAX_CHANGE) as DriftParameter[]) expect(ONLINE_MAX_CHANGE[name]).toBeLessThanOrEqual(4e-3);
  });
});
