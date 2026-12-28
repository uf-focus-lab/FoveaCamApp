// virtual
// The Multi Tracking app's own tours on the simulated rig of run 26
// (support/rig-tracked-tour.ts), sent as app/modules/multi-fovea sends them:
// rig run 32 (2026-12-20) underran the untouched default tour after a minute,
// faulted a tracked object beside a ring and a strip with Accuracy, and
// restarted a tracked strip whose tracker kept losing its dot.
//  - default: one target of each program: a stereo
//    object at x −0.004 rad (2 ms pulse), a ring on L at 0 and a one-row
//    strip on R at +0.004 rad with fastest turns, both on the shared 50 Hz
//    code clock with a one-period deadline, for half a minute: untouched
//    for ten seconds, then sent again every 250 ms for the strip's measured
//    axis, as when the rig's strip switched to its idle law. The app's
//    auto-axis gives any axis in ±90°: the re-sends sweep it end to end in
//    15° steps, every other one at random.
//  - object: the object tracked on the strip's idle dot (a 4-LED dot running
//    the strip in 2 s, then jumping back), fed through the native IMM brick
//    as the app links it, beside the fixed ring and strip.
//  - strip: the strip alone, stereo, tracked on the dot.
// A tracked case loses the dot every few seconds (the tracker reports it not
// found; the brick stops sampling, its last sample coasts and holds) and finds
// it again where it has run on to. As in the app, the list is sent again
// every 250 ms for a turned strip axis and on a vergence change; one that
// finds the track lost leaves its visit out, and the track's return sends it
// back. Midway the tour is stopped and started (visits([]), then the list).
// Nothing faults or restarts, every visit keeps a bounded gap and a tracked
// visit flies again soon after each return. A list kept through a loss flies
// the track's held aim. Every case is accepted in both profiles and flies
// under the same bounds; the baseline caps only pace the tracked strip's tour
// slower.
// A case that fails while the machine withheld the processor longer than the
// stall the stream is built to survive says so and flies again, but for a
// refusal, a guard fault or a command past the range; one stalled on every
// attempt fails as inconclusive.
// PROFILE=lifted,baseline (default both), ONLY=<case>, SECONDS=<per case>,
// VERBOSE=1. The fast gate (CI_FAST=1) flies the lifted object case alone.
import assert from "node:assert/strict";
import { steadyNowNs } from "core";
import type { ExposureRecord, Visit } from "core/Motion";
import { createImmPredictor } from "core/Tracker";
import { CAP_V, CX, CY, F, guardFault, med, openRig, p95 } from "./support/rig-tracked-tour.ts";
import { FORGOTTEN_MS, SURVIVED_STALL_MS, watchHost } from "./support/host-stall.ts";
import { sleep } from "./support/sim.ts";

const FAST = process.env.CI_FAST === "1";
const PROFILES = (process.env.PROFILE?.split(",") ?? (FAST ? ["lifted"] : ["lifted", "baseline"])) as ("lifted" | "baseline")[];
const ONLY = process.env.ONLY ?? (FAST ? "object" : undefined);
const DEG = Math.PI / 180;
const CODE_US = 20_000, AMP_RAD = 0.1 * DEG, OBJECT_US = 2000, STRIP_FLYBACK_US = 8000;
// planner/live.ts: the measured readout plus its guard.
const READOUT_US = 8250 + 750;
// session.ts: the IMM brick of a tracked target.
const IMM = { rateHz: 60, maxAgeUs: 150_000, maxSpeedRadS: 0.5 };
const RESEND_MS = 250;
// The tracker finds the dot for this long, then loses it for that long.
const FOUND_MS = 2600, LOST_MS = 1400;
// Between two of its exposures a visit waits at most one resend interval
// and three code periods (its window, the boundary it lands after and one
// its deadline skips): a tour sent again that often starves none of its
// visits. A tracked visit flies again within REACQUIRE_MS of its track's
// return, and every visit within it of a restart.
const GAP_MS = RESEND_MS + 3 * CODE_US / 1000, REACQUIRE_MS = 250;
// A lost track's aim holds still from its coast's end (IMM latency, age
// limit and brake) on.
const HELD_AFTER_MS = 250, HELD_RAD = 1e-9;

// How often a stalled case flies.
const ATTEMPTS = 3;

type Name = "object" | "ring" | "strip";
type Aim = { angles: { x: number; y: number }; distanceMm?: number } | { track: number };

// The strip's idle law: the dot runs 600 → 900 px of the wide camera along
// y 590 px in 2 s, then starts over.
const dotAt = (s: number) => ({ x: 600 + 300 * ((s / 2) % 1), y: 590 });

function visitOf(name: Name, id: number, aim: Aim, eye: "L" | "R" | "both", originNs: bigint, stripAxisDeg: number): Visit {
  const cameras = eye === "both" ? ["L", "R"] : [eye];
  if (name === "object") return { id, eye, target: aim, dwellUs: OBJECT_US, pulseUs: OBJECT_US, cameras } as Visit;
  const clock = { phaseAnchorNs: originNs, codePeriodUs: CODE_US, codeAnchorNs: originNs, deadlineUs: CODE_US };
  const shape = name === "ring"
    ? { kind: "ring", periodUs: CODE_US, ampRad: AMP_RAD, ratio: 1, axisRad: 0, invert: false }
    : { kind: "raster", rows: 1, rowUs: CODE_US, blankUs: 0, flybackUs: STRIP_FLYBACK_US, ampXRad: AMP_RAD, ampYRad: 0, axisRad: (stripAxisDeg + 90) * DEG };
  return { id, eye, target: aim, cameras, shape, dwellUs: CODE_US, ...(name === "strip" && { fastest: true }), ...clock } as Visit;
}

type Member = { name: Name; eye: "L" | "R" | "both"; at?: { x: number; y: number }; tracked?: boolean };
// `editsFromS`: from then on the list is sent again as the app sends it;
// `restart`: midway the tour is stopped and started. A `steady` case's
// tracker never loses the dot, and each visit holds the static tour's pace:
// at least `minHz`, no gap past `gapMs`.
type Steady = { minHz: { lifted: number; baseline: number }; gapMs: number };
type Case = { name: string; members: Member[]; seconds: number; editsFromS: number; restart: boolean; steady?: Steady };
const CASES: Case[] = [
  { name: "default", seconds: 30, editsFromS: 10, restart: false, members: [
    { name: "object", eye: "both", at: { x: -0.004, y: 0 } },
    { name: "ring", eye: "L", at: { x: 0, y: 0 } },
    { name: "strip", eye: "R", at: { x: 0.004, y: 0 } },
  ] },
  { name: "object", seconds: 24, editsFromS: 0, restart: true, members: [
    { name: "object", eye: "both", tracked: true },
    { name: "ring", eye: "L", at: { x: 0, y: 0 } },
    { name: "strip", eye: "R", at: { x: 0.004, y: 0 } },
  ] },
  { name: "strip", seconds: 24, editsFromS: 0, restart: true, members: [{ name: "strip", eye: "both", tracked: true }] },
  // Rig runs 33/34: the tracked strip beside the ring and the fixed strip
  // starved them (30–46 gaps > 250 ms a minute, 63 replans/s). The samples
  // are bound into the planned tour, never restarting it, at a share of the
  // planner thread. Aimed at a fixed point the same roster flies 9.4–10 Hz
  // (7.7 Hz tracked within the baseline caps),
  // every gap 120 ms (two 20 ms windows on both cameras and their readouts);
  // a landing the moved track no longer fits in its time lands up to three
  // code periods later (and triggers sharing an open move on by 1 µs each).
  { name: "tracked-strip", seconds: 16, editsFromS: Infinity, restart: false, steady: { minHz: { lifted: 9, baseline: 7 }, gapMs: 120 + 3 * CODE_US / 1000 + 1 }, members: [
    { name: "strip", eye: "both", tracked: true },
    { name: "ring", eye: "L", at: { x: 0, y: 0 } },
    { name: "strip", eye: "R", at: { x: 0.004, y: 0 } },
  ] },
];

let seed = 7;
const random = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
const SWEEP_DEG = 15;
let axes = 0;
const nextAxisDeg = () => (axes++ % 2 ? 180 * random() - 90 : -90 + SWEEP_DEG * ((axes >> 1) % (180 / SWEEP_DEG + 1)));
const fired = (r: ExposureRecord) => r.status === "Ok" || r.status === "Short" || r.status === "Late";
const openNs = (r: ExposureRecord) => r.left?.riseNs ?? r.right?.riseNs ?? r.triggerNs;

const failures: string[] = [];
const host = watchHost();
for (const profile of PROFILES) {
  const rig = await openRig(profile);
  const { m, sim } = rig;
  // One strobe for both pulse lengths: the 20 ms windows read Short.
  for (const eye of ["L", "R"]) await sim.ctl(`strobe ${eye} 30 ${OBJECT_US - 20} 5`);
  m.setReadout({ L: READOUT_US, R: READOUT_US });
  let nextTrack = 500, nextVisit = 1;
  try {
    const flights = CASES.map((c) => ({ c, attempt: 1 }));
    for (const { c, attempt } of flights) {
      if (ONLY && !c.name.includes(ONLY)) continue;
      const seconds = Number(process.env.SECONDS ?? c.seconds);
      const trackId = nextTrack++;
      const tracked = c.members.some((x) => x.tracked);
      const owner = new Map<number, Member>();
      let originNs = steadyNowNs();
      let stripAxisDeg = 0, distanceMm: number | undefined;
      let live = false, running = true;
      const refusals: string[] = [];
      let inTour = false;
      const send = async (list?: Member[]) => {
        const visits: Visit[] = [];
        for (const x of list ?? c.members) {
          if (x.tracked && !live) continue;
          const aim: Aim = x.tracked ? { track: trackId } : { angles: { ...x.at! }, ...(distanceMm !== undefined && { distanceMm }) };
          const id = nextVisit++;
          owner.set(id, x);
          visits.push(visitOf(x.name, id, aim, x.eye, originNs, stripAxisDeg));
        }
        inTour = tracked && live;
        try {
          if (visits.length) await m.visits(visits, { repeat: true });
          else m.halt();
        } catch (e: any) {
          // A later edit took its place.
          if (e.code !== "Superseded") refusals.push(`${e.code} ${e.message}`);
        }
      };

      const imm = tracked ? createImmPredictor({ rateHz: IMM.rateHz, maxGapMs: IMM.maxAgeUs / 1000, name: `app-imm-${trackId}` }) : null;
      imm?.setParams({ frame: { fx: F, fy: F, cx: CX, cy: CY }, offset: { x: 0, y: 0 }, distanceMm: Infinity, maxAgeMs: IMM.maxAgeUs / 1000, maxSpeedRadS: IMM.maxSpeedRadS } as never);
      const unlink = imm ? m.linkTrack(trackId, imm) : null;
      const t0 = steadyNowNs();
      const returns: bigint[] = [], losses: bigint[] = [];
      let seq = 0;
      const feed = (async () => {
        while (running && imm) {
          const now = steadyNowNs();
          const s = Number(now - t0) / 1e9;
          const found = !!c.steady || (s * 1000) % (FOUND_MS + LOST_MS) < FOUND_MS;
          const at = now - 20_000_000n;
          const p = dotAt(Number(at - t0) / 1e9);
          imm.ingest({ found, center: found ? p : { x: 0, y: 0 }, bbox: found ? { x: p.x - 6, y: p.y - 6, width: 12, height: 12 } : { x: 0, y: 0, width: 0, height: 0 }, seq: seq++, deviceTimestamp: at } as never);
          if (found !== live) {
            live = found;
            (found ? returns : losses).push(now);
            // A returning track joins the tour at once.
            if (found && !inTour) await send();
          }
          await sleep(1000 / 60);
        }
      })();
      if (tracked) while (!live) await sleep(5);

      const f0 = rig.faults.length, e0 = rig.exposures.length, p0 = m.probe();
      await send();
      const tStart = steadyNowNs(), startMs = host.nowMs();
      await rig.sim.behind();
      let faultedProbes = 0, stopStart = false, stoppedNs = 0n, startedNs = 0n, startedLive = false;
      const states = new Set<string>();
      let lastResend = -Infinity;
      for (;;) {
        await sleep(50);
        const ms = Number(steadyNowNs() - tStart) / 1e6;
        if (ms >= seconds * 1000) break;
        const p = m.probe();
        if (p.lanes.some((l) => l.state === "faulted")) faultedProbes++;
        for (const l of p.lanes) states.add(l.state);
        if (ms < c.editsFromS * 1000) continue;
        if (c.restart && !stopStart && ms >= seconds * 500) {
          stopStart = true;
          stoppedNs = steadyNowNs();
          await m.visits([]);
          await sleep(500);
          originNs = steadyNowNs();
          await send();
          startedNs = steadyNowNs();
          startedLive = live;
          continue;
        }
        if (ms - lastResend >= RESEND_MS && (!tracked || live || c.members.length > 1)) {
          lastResend = ms;
          stripAxisDeg = nextAxisDeg();
          if (c.restart && ms % 3000 < RESEND_MS) {
            distanceMm = distanceMm === undefined ? 1500 : undefined;
            imm?.setParams({ distanceMm: distanceMm ?? Infinity } as never);
          }
          await send();
        }
      }
      const tEnd = steadyNowNs();
      running = false;
      await feed;
      const p1 = m.probe();
      const behind = await rig.sim.behind();
      await m.visits([]);
      unlink?.();
      imm?.release();
      m.dropTrack(trackId);
      await sleep(300);

      const recs = rig.exposures.slice(e0).filter((r) => r.visitId != null && owner.has(r.visitId));
      const statuses: Record<string, number> = {};
      for (const r of recs) statuses[r.status] = (statuses[r.status] ?? 0) + 1;
      const fs = rig.faults.slice(f0);
      const kinds: Record<string, number> = {};
      for (const f of fs) kinds[`${f.kind}/${f.detail}${f.lane ? `/${f.lane}` : ""}`] = (kinds[`${f.kind}/${f.detail}${f.lane ? `/${f.lane}` : ""}`] ?? 0) + 1;
      const fail: string[] = [];
      const underruns = p1.underruns - p0.underruns, restarts = p1.restarts - p0.restarts;
      const planFaults = fs.filter((f) => f.source === "planner" && f.kind === "plan").length;
      if (refusals.length) fail.push(`refused at the call: ${[...new Set(refusals)].join("; ")}`);
      if (underruns) fail.push(`${underruns} underruns`);
      if (restarts) fail.push(`${restarts} restarts`);
      if (planFaults) fail.push(`${planFaults} plan faults`);
      // No trigger is refused as Overlap: every window a restart keeps holds
      // its camera through its readout.
      if (statuses.Overlap) fail.push(`${statuses.Overlap} Overlap`);
      if (faultedProbes) fail.push(`faulted in ${faultedProbes} probes`);
      // A tracked visit's gaps over the track's absence are its own.
      const absent = losses.map((l) => [l, returns.find((r) => r > l) ?? tEnd] as const);
      const excused = (a: bigint, b: bigint) => absent.some(([l, r]) => a < r + BigInt(REACQUIRE_MS * 1e6) && b > l);
      const cut = stopStart ? [stoppedNs, startedNs + BigInt(REACQUIRE_MS * 1e6)] as const : null;
      const rows: string[] = [];
      for (const x of c.members) {
        const times = recs.filter((r) => owner.get(r.visitId!) === x && fired(r)).map(openNs).filter((t): t is bigint => t != null).sort((a, b) => (a < b ? -1 : 1));
        let gapMax = 0;
        const gaps: number[] = [];
        for (let i = 1; i < times.length; i++) {
          if (cut && times[i] > cut[0] && times[i - 1] < cut[1]) continue;
          if (x.tracked && excused(times[i - 1], times[i])) continue;
          const g = Number(times[i] - times[i - 1]) / 1e6;
          gaps.push(g);
          if (process.env.VERBOSE && g > 150) console.log("GAP", x.name, g.toFixed(0), "at", (Number(times[i - 1] - tStart) / 1e6).toFixed(0), "ms; losses", losses.map((l) => (Number(l - tStart) / 1e6).toFixed(0)).join(","), "returns", returns.map((l) => (Number(l - tStart) / 1e6).toFixed(0)).join(","));
          gapMax = Math.max(gapMax, g);
        }
        const hz = times.length > 1 ? (times.length - 1) / (Number(times.at(-1)! - times[0]) / 1e9) : 0;
        if (times.length < seconds * 2) fail.push(`${x.name} starved (${times.length})`);
        if (gapMax > (c.steady?.gapMs ?? GAP_MS)) fail.push(`${x.name} gap ${gapMax.toFixed(0)} ms`);
        if (c.steady && hz < c.steady.minHz[profile]) fail.push(`${x.name} ${hz.toFixed(1)} Hz`);
        const resumed = stopStart && (!x.tracked || startedLive) ? Number((times.find((t) => t > startedNs) ?? tEnd) - startedNs) / 1e6 : null;
        if (resumed !== null && resumed > REACQUIRE_MS) fail.push(`${x.name} back ${resumed.toFixed(0)} ms after the restart`);
        if (x.tracked) {
          const late = returns.filter((r) => r > tStart && r < tEnd - BigInt(REACQUIRE_MS * 1e6) && !(cut && r > cut[0] - BigInt(REACQUIRE_MS * 1e6) && r < cut[1]))
            .map((r) => { const t = times.find((u) => u > r); return t ? Number(t - r) / 1e6 : Infinity; });
          const worst = Math.max(0, ...late);
          if (worst > REACQUIRE_MS) fail.push(`${x.name} back ${worst.toFixed(0)} ms after its track's return`);
          // A list kept through a loss flies the track's held aim: the
          // last sample coasted to its age limit and braked to rest.
          let held = "";
          if (c.members.length === 1) {
            const spreads: number[] = [];
            for (const [l, r] of absent) {
              const lit = recs.filter((q) => owner.get(q.visitId!) === x && fired(q) && q.left?.track && openNs(q)! > l + BigInt(HELD_AFTER_MS * 1e6) && openNs(q)! < r);
              if (r - l < BigInt(2 * HELD_AFTER_MS * 1e6) || (stopStart && l < cut![1] && r > cut![0])) continue;
              if (!lit.length) fail.push(`${x.name} not flown while its track was lost`);
              const xs = lit.map((q) => q.left!.track!.direction.x), ys = lit.map((q) => q.left!.track!.direction.y);
              spreads.push(Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)));
            }
            const spread = Math.max(0, ...spreads);
            if (spread > HELD_RAD) fail.push(`${x.name} held aim moved ${spread.toExponential(1)} rad`);
            held = ` held ${spreads.length} losses ±${spread.toExponential(0)} rad`;
          }
          rows.push(`${x.name} ${hz.toFixed(1)} Hz gap med ${med(gaps).toFixed(0)} p95 ${p95(gaps).toFixed(0)} max ${gapMax.toFixed(0)} ms back ≤ ${worst.toFixed(0)} ms (${late.length} returns)${held}${resumed !== null ? ` restarted ${resumed.toFixed(0)} ms` : ""}`);
        } else rows.push(`${x.name} ${hz.toFixed(1)} Hz gap med ${med(gaps).toFixed(0)} p95 ${p95(gaps).toFixed(0)} max ${gapMax.toFixed(0)} ms${resumed !== null ? ` restarted ${resumed.toFixed(0)} ms` : ""}`);
      }
      const name = `${profile}/${c.name}`;
      const guarded = Object.keys(kinds).some(guardFault) || rig.worst() > CAP_V;
      if (guarded) fail.push(`guard fault or ${rig.worst().toFixed(1)} V`);
      const excusable = fail.length > 0 && !guarded && !refusals.length && !planFaults;
      const stalledMs = excusable ? Math.max(host.worst(startMs), behind.withheld) : 0;
      const stalled = stalledMs > SURVIVED_STALL_MS;
      const verdict = !fail.length ? "pass" : stalled ? `inconclusive (host stalled ${stalledMs.toFixed(0)} ms, flight ${attempt} of ${ATTEMPTS})` : "FAIL";
      if (stalled) await sleep(FORGOTTEN_MS);
      if (stalled && attempt < ATTEMPTS) flights.splice(flights.findIndex((f) => f.c === c && f.attempt === attempt) + 1, 0, { c, attempt: attempt + 1 });
      else if (fail.length) failures.push(`${name}: ${stalled ? `${verdict}: ` : ""}${fail.join("; ")}`);
      console.log(`${verdict} ${name.padEnd(16)} ${rows.join(" | ")} | ${JSON.stringify(statuses)} ${JSON.stringify(kinds)} underruns ${underruns} restarts ${restarts} replans ${p1.replans - p0.replans} (${((p1.replans - p0.replans) / Number((tEnd - tStart) / 1_000_000n) * 1000).toFixed(1)}/s) late ${p1.lateRetries - p0.lateRetries} states ${[...states].join(",")} behind ${behind.worst.toFixed(1)}/${behind.mean.toFixed(2)} ms reserve ${(p1.planning.reserveUs / 1000).toFixed(0)} reply ${(p1.planning.replyUs / 1000).toFixed(0)} ms${fail.length ? ` | ${fail.join("; ")}` : ""}`);
    }
  } finally {
    const worst = rig.worst();
    await rig.close();
    // The controller takes no ENABLE within half a second of the last.
    await sleep(500);
    console.log(`${profile}: worst command or mirror ${worst.toFixed(1)} V`);
  }
}
await host.close();
assert.deepEqual(failures, [], "the app's tours fly without faults, underruns or restarts");
