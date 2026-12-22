// timeout-s: 420
// MirrorLink's scans across the app's amplitude range, sent as
// app/modules/mirror-link/scan-program.ts sends them, on the simulated rig's
// lifted profile (support/rig-tracked-tour.ts) with the rig's calibrated eye
// models (fixtures/mirror-link-rig-eye-models.json) and its 8116 µs sensor
// readout: rings and sawtooths at 50 and 20 Hz from 0.4° to the 2° limit, and
// an operator's saved 256-row snake (fixtures/mirror-link-owner-scan.json) and
// a 2° × 2° one. Each starts on both eyes and its windows, exposed as
// session.ts exposes them, come back Ok with no underrun. The saved settings
// also fly with the eyes alternating.
//
// A ring faster than the mirror's slew is refused naming the largest
// amplitude that draws on the refused eye; that eye then flies it.
//
// A sawtooth is one row with the planner's minimum-time flyback inside the
// period, which it keeps exactly or is refused naming the period its turns
// take: a code read along the sweep scrolls at any other period. At 50 Hz one of
// up to 1° sweeps at least half its period.
// A snake asks to keep its authored period; where its turns cannot,
// the planner flies it at the shortest period they can and the test reports
// the period and valid share it reached. Snake batches that open within the
// cameras' readout of the previous close alternate frames.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { steadyNowNs } from "core";
import type { ScanProgram, ScanTiming } from "core/Motion";
import { dirOf, openRig } from "./support/rig-tracked-tour.ts";
import { sleep } from "./support/sim.ts";

const OWNER = JSON.parse(readFileSync(new URL("./fixtures/mirror-link-owner-scan.json", import.meta.url), "utf8"));
const DEG = Math.PI / 180;
const SECONDS = Number(process.env.SECONDS ?? 2);
const READOUT_US = 8116;
const RIG_EYES = JSON.parse(readFileSync(new URL("./fixtures/mirror-link-rig-eye-models.json", import.meta.url), "utf8"));
// The snake's first call plans from scratch; repeats are memoised. At the
// lifted 6 V/ms² the owner's snake turns in about 2.9 s, and a 2° × 2° one
// plans a raster of about 4 s, whose first call takes longer.
const SCAN_CALL_MS = 1000;
const WIDE_SNAKE_CALL_MS = 1300;
const SNAKE_PERIOD_US = 3.0e6;
type Eye = "L" | "R";
type Mode = "ellipse" | "sawtooth" | "zigzag";
type Case = { mode: Mode; hz?: number; amp: number; ampY?: number; alternating?: boolean; largestOf?: Eye };

const SAW_FLYBACK_US = 8000;
const snakePeriod = (p: typeof OWNER) => p.zigzag_rows * (p.zigzag_row_duration_us + p.zigzag_row_blank_us) + p.zigzag_flyback_blank_us;

function program(c: Case, center: { x: number; y: number }): ScanProgram {
  const at = { angles: center };
  const p = OWNER;
  if (c.mode === "ellipse")
    return { center: at, shape: { kind: "ring", periodUs: Math.round(1e6 / c.hz!), ampRad: c.amp * DEG, ratio: p.scan_ratio, axisRad: p.scan_axis_deg * DEG } };
  if (c.mode === "sawtooth") {
    const period = Math.round(1e6 / c.hz!);
    return {
      center: at, fastest: { periodUs: period, exact: true },
      shape: { kind: "raster", rows: 1, rowUs: period - SAW_FLYBACK_US, blankUs: 0, flybackUs: SAW_FLYBACK_US, ampXRad: c.amp * DEG, ampYRad: 0, axisRad: p.scan_axis_deg * DEG },
    };
  }
  return {
    center: at, fastest: { periodUs: snakePeriod(p) },
    shape: { kind: "snake", rows: p.zigzag_rows, rowUs: p.zigzag_row_duration_us, blankUs: p.zigzag_row_blank_us, flybackUs: p.zigzag_flyback_blank_us, ampXRad: c.amp * DEG, ampYRad: c.ampY! * DEG },
  };
}

// The smallest time from a window's close to the next one's open.
function closeToOpen(periodUs: number, windows: { tOffsetUs: number; pulseUs: number }[]) {
  const s = windows.map((w) => ({ open: ((w.tOffsetUs % periodUs) + periodUs) % periodUs, pulse: w.pulseUs })).sort((a, b) => a.open - b.open);
  let gap = Infinity;
  for (let i = 0; i < s.length; i++) gap = Math.min(gap, (i + 1 < s.length ? s[i + 1]!.open : s[0]!.open + periodUs) - s[i]!.open - s[i]!.pulse);
  return gap;
}

// scan-program.ts appliedScan: the windows inside the drawn sweeps.
function windowsOf(c: Case, t: ScanTiming) {
  if (c.mode === "ellipse") return { periodUs: 2 * t.periodUs, windows: t.sweeps.map((s) => ({ tOffsetUs: s.startUs, pulseUs: s.lengthUs })) };
  if (c.mode === "sawtooth") {
    const s = t.sweeps[0]!, [w0, w1] = OWNER.saw_window;
    const start = Math.round(s.startUs + w0 * s.lengthUs);
    return { periodUs: t.periodUs, windows: [{ tOffsetUs: start, pulseUs: Math.max(1, Math.round(s.startUs + w1 * s.lengthUs) - start) }] };
  }
  let windows = [];
  for (let first = 0; first < t.sweeps.length; first += OWNER.zigzag_batch_rows) {
    const last = t.sweeps[Math.min(t.sweeps.length, first + OWNER.zigzag_batch_rows) - 1]!;
    windows.push({ tOffsetUs: t.sweeps[first]!.startUs, pulseUs: last.startUs + last.lengthUs - t.sweeps[first]!.startUs });
  }
  let periodUs = t.periodUs;
  if (closeToOpen(periodUs, windows) < READOUT_US) {
    windows = windows.map((w, k) => (k % 2 ? { ...w, tOffsetUs: w.tOffsetUs + periodUs } : w));
    periodUs *= 2;
    // Each window closes a readout, and 20 µs for the clock mapping, before the next opens.
    const opens = windows.map((w) => ((w.tOffsetUs % periodUs) + periodUs) % periodUs);
    const order = opens.map((_, i) => i).sort((a, b) => opens[a]! - opens[b]!);
    order.forEach((i, k) => {
      const next = k + 1 < order.length ? opens[order[k + 1]!]! : opens[order[0]!]! + periodUs;
      const over = opens[i]! + windows[i]!.pulseUs + READOUT_US + 20 - next;
      if (over > 0) windows[i] = { ...windows[i]!, pulseUs: Math.max(1, windows[i]!.pulseUs - Math.ceil(over)) };
    });
  }
  // The simulated camera's strobe has one width: the shortest window's.
  const shortest = Math.min(...windows.map((w) => w.pulseUs));
  return { periodUs, windows: windows.map((w) => ({ ...w, pulseUs: shortest })) };
}

const nextSlotNs = (firstNs: bigint, periodNs: bigint, fromNs: bigint) =>
  firstNs >= fromNs ? firstNs - ((firstNs - fromNs) / periodNs) * periodNs : firstNs + ((fromNs - firstNs + periodNs - 1n) / periodNs) * periodNs;

const cases: Case[] = [];
for (const mode of ["ellipse", "sawtooth"] as const)
  for (const hz of [50, 20])
    for (const amp of [0.4, 1, 2]) cases.push({ mode, hz, amp });
cases.push({ mode: "zigzag", amp: OWNER.zigzag_amp_x, ampY: OWNER.zigzag_amp_y }, { mode: "zigzag", amp: 2, ampY: 2 });
cases.push(
  { mode: "ellipse", hz: OWNER.scan_hz, amp: OWNER.scan_amp, alternating: true },
  { mode: "sawtooth", hz: OWNER.scan_hz, amp: OWNER.scan_amp, alternating: true },
  { mode: "zigzag", amp: OWNER.zigzag_amp_x, ampY: OWNER.zigzag_amp_y, alternating: true },
);
const only = process.env.ONLY ? new RegExp(process.env.ONLY) : null;
const nameOf = (c: Case) => `${c.mode}${c.hz ? ` ${c.hz} Hz` : ""} ${+c.amp.toFixed(3)}°${c.ampY !== undefined ? ` × ${c.ampY}°` : ""}${c.alternating ? " alternating" : ""}${c.largestOf ? ` (${c.largestOf} largest)` : ""}`;

const rig = await openRig("lifted", RIG_EYES);
const { m, sim } = rig;
m.setReadout({ L: READOUT_US, R: READOUT_US });
const center = dirOf({ x: 765, y: 590 });
const table: string[] = ["| scan | period ms | valid % | exposures L / R (Ok / all) | scan() ms L / R |", "|---|---|---|---|---|"];
const failures: string[] = [];
try {
  for (const c of cases) {
    const name = nameOf(c);
    if (only && !only.test(name)) continue;
    // Stopping the scan before is part of starting this one.
    const p0 = m.probe(), f0 = rig.faults.length;
    for (const eye of ["L", "R"] as Eye[]) m.follow(eye, { angles: center });
    await sleep(300);
    const anchorNs = steadyNowNs() + 30_000_000n;
    const drawn = {} as Record<Eye, { periodUs: number; windows: { tOffsetUs: number; pulseUs: number }[]; timing: ScanTiming; ms: number }>;
    let refused: string | null = null;
    for (const eye of ["L", "R"] as Eye[]) {
      const t0 = performance.now();
      try {
        const t = m.scan(eye, program(c, center), { phaseAnchorNs: anchorNs });
        const ms = performance.now() - t0;
        drawn[eye] = { ...windowsOf(c, (eye === "L" ? t.left : t.right)!), timing: (eye === "L" ? t.left : t.right)!, ms };
      } catch (e: any) {
        refused = `${eye} ${e.code} ${e.message}`;
        const largest = e.largestAmpRad / DEG;
        if (c.mode === "ellipse" && c.largestOf !== eye && (e.code === "Slew" || e.code === "Acceleration") && largest > 0 && largest < c.amp) {
          refused += ` · largest ${largest.toFixed(3)}°`;
          cases.push({ ...c, amp: largest, largestOf: eye });
        } else if (!(c.mode === "sawtooth" && /fastest turns take a/.test(e.message))) failures.push(`${name}: refused ${refused}`);
        break;
      }
      await sleep(0);
    }
    if (refused) {
      table.push(`| ${name} | refused: ${refused} | | | |`);
      console.log(`${name}: REFUSED ${refused}`);
      continue;
    }
    // The cameras expose for the pulse: the simulated strobe as long as the eye's shortest window.
    for (const eye of ["L", "R"] as Eye[])
      await sim.ctl(`strobe ${eye} 30 ${Math.max(1, Math.min(...drawn[eye].windows.map((w) => w.pulseUs)) - 20)} 5`);
    const from = rig.exposures.length;
    const fromNs = steadyNowNs() + 10_000_000n;
    const ids: number[] = [];
    for (const eye of ["L", "R"] as Eye[]) {
      const { periodUs, windows } = drawn[eye];
      // Alternating: each eye exposes every other frame, the eyes out of step.
      const every = c.alternating ? 2 * periodUs : periodUs;
      const shift = c.alternating && eye === "R" ? BigInt(periodUs) * 1000n : 0n;
      windows.forEach((w, slot) => ids.push(m.expose({
        cameras: [eye], pulseUs: w.pulseUs, slot, program: 1,
        atNs: nextSlotNs(anchorNs + shift + BigInt(w.tOffsetUs) * 1000n, BigInt(every) * 1000n, fromNs), everyUs: every,
      })));
    }
    // A snake shows two whole frames of exposures.
    const longest = Math.max(drawn.L.periodUs, drawn.R.periodUs) * (c.alternating ? 2 : 1);
    await sleep(Math.max(SECONDS * 1000, c.mode === "zigzag" ? 2 * longest / 1000 + 300 : longest / 1000 + 500));
    for (const id of ids) m.cancelExposure(id);
    const p1 = m.probe();
    const counts: Record<Eye, Record<string, number>> = { L: {}, R: {} };
    const reasons = new Set<string>();
    for (const r of rig.exposures.slice(from)) {
      const eye = r.cameras.find((k): k is Eye => k === "L" || k === "R");
      if (!eye || r.status === "Cancelled") continue;
      counts[eye][r.status] = (counts[eye][r.status] ?? 0) + 1;
      if (r.status !== "Ok") reasons.add(`${eye} ${r.status} slot ${r.slot}: ${r.reason ?? ""}`);
    }
    const faults = rig.faults.slice(f0).map((f) => `${f.lane ?? "-"} ${f.kind} ${f.detail}`);
    const underruns = p1.underruns - p0.underruns, restarts = p1.restarts - p0.restarts;
    const total = (e: Eye) => Object.values(counts[e]).reduce((a, b) => a + b, 0);
    const t = drawn.L.timing;
    table.push(`| ${name} | ${(t.periodUs / 1000).toFixed(1)} | ${(t.validFraction * 100).toFixed(0)} | ${counts.L.Ok ?? 0}/${total("L")} · ${counts.R.Ok ?? 0}/${total("R")} | ${drawn.L.ms.toFixed(0)} / ${drawn.R.ms.toFixed(0)} |`);
    console.log(`${name}: L ${(drawn.L.timing.periodUs / 1000).toFixed(1)} ms valid ${(drawn.L.timing.validFraction * 100).toFixed(0)}% ${JSON.stringify(counts.L)}; R ${(drawn.R.timing.periodUs / 1000).toFixed(1)} ms ${JSON.stringify(counts.R)}; scan ${drawn.L.ms.toFixed(0)}/${drawn.R.ms.toFixed(0)} ms${underruns ? ` underruns ${underruns}` : ""}${faults.length ? ` faults ${faults.join(" | ")}` : ""}${reasons.size ? ` ${[...reasons].slice(0, 3).join("; ")}` : ""}`);
    for (const eye of ["L", "R"] as Eye[]) {
      const frames = c.mode === "zigzag" ? (counts[eye].Ok ?? 0) / drawn[eye].windows.length * (drawn[eye].periodUs / drawn[eye].timing.periodUs) : 1;
      if (!(total(eye) > 0 && counts[eye].Ok === total(eye) && frames >= (c.mode === "zigzag" && !c.alternating ? 2 : 1 / 2)))
        failures.push(`${name} ${eye}: ${JSON.stringify(counts[eye])}`);
      const callMs = c.mode === "zigzag" && c.amp > OWNER.zigzag_amp_x ? WIDE_SNAKE_CALL_MS : SCAN_CALL_MS;
      if (drawn[eye].ms > callMs) failures.push(`${name} ${eye}: scan() took ${drawn[eye].ms.toFixed(0)} ms`);
      if (c.mode === "sawtooth" && drawn[eye].timing.periodUs !== Math.round(1e6 / c.hz!)) failures.push(`${name} ${eye}: period ${drawn[eye].timing.periodUs} µs`);
      if (c.mode === "sawtooth" && c.hz === 50 && c.amp <= 1 && drawn[eye].timing.validFraction < 0.5) failures.push(`${name} ${eye}: sweeps ${(drawn[eye].timing.validFraction * 100).toFixed(1)} % of its period`);
      if (c.mode === "zigzag" && c.amp === OWNER.zigzag_amp_x && drawn[eye].timing.periodUs > SNAKE_PERIOD_US) failures.push(`${name} ${eye}: period ${drawn[eye].timing.periodUs} µs`);
    }
    if (underruns || restarts) failures.push(`${name}: ${underruns} underruns, ${restarts} restarts`);
    if (faults.length) failures.push(`${name}: faults ${faults.join(" | ")}`);
  }
} finally {
  await rig.close();
}
console.log(table.join("\n"));
assert.deepEqual(failures, []);
console.log("103-mirror-link-scans-sim: rings, sawtooths and snakes across the amplitude range fly Ok on both eyes, or the ring names the largest that does OK.");
