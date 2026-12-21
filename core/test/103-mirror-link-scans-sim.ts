// timeout-s: 300
// MirrorLink's scans with an operator's saved settings (fixtures/
// mirror-link-owner-scan.json: a 50 Hz ring and sawtooth at 0.4°, a 256-row
// snake), sent as app/modules/mirror-link/scan-program.ts sends them, on the
// simulated rig's lifted profile (support/rig-tracked-tour.ts): each starts on
// both eyes, alone and alternating with the other eye, and its windows,
// exposed as session.ts exposes them, come back Ok for 3 s. A sawtooth is one
// row with the planner's minimum-time flyback inside the period. The snake's
// turns cannot keep its 1.96 s period at that span: it flies at the first
// longer period whose rows keep their share of the frame (6.2 s here). Its
// four-row batches open 2.5 ms after the last closed, inside the readout, so
// the trigger planner refuses every other one (Overlap); its exposures are
// reported, not asserted.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { steadyNowNs } from "core";
import type { ScanProgram, ScanTiming } from "core/Motion";
import { dirOf, openRig } from "./support/rig-tracked-tour.ts";
import { sleep } from "./support/sim.ts";

const OWNER = JSON.parse(readFileSync(new URL("./fixtures/mirror-link-owner-scan.json", import.meta.url), "utf8"));
const DEG = Math.PI / 180;
const SECONDS = Number(process.env.SECONDS ?? 3);
const READOUT_US = 9000;
type Eye = "L" | "R";
type Mode = "ellipse" | "sawtooth" | "zigzag";

// scan-program.ts: the sawtooth's placeholder flyback, replaced by the
// planner's minimum-time turns.
const SAW_FLYBACK_US = 8000;
const periodOf = (p: typeof OWNER) => Math.round(1e6 / p.scan_hz);
const snakePeriod = (p: typeof OWNER) => p.zigzag_rows * (p.zigzag_row_duration_us + p.zigzag_row_blank_us) + p.zigzag_flyback_blank_us;

function program(mode: Mode, p: typeof OWNER, center: { x: number; y: number }, periodUs?: number): ScanProgram {
  const at = { angles: center };
  if (mode === "ellipse")
    return { center: at, shape: { kind: "ring", periodUs: periodOf(p), ampRad: p.scan_amp * DEG, ratio: p.scan_ratio, axisRad: p.scan_axis_deg * DEG } };
  if (mode === "sawtooth") {
    const period = periodOf(p);
    return {
      center: at, fastest: { periodUs: period },
      shape: { kind: "raster", rows: 1, rowUs: period - SAW_FLYBACK_US, blankUs: 0, flybackUs: SAW_FLYBACK_US, ampXRad: p.scan_amp * DEG, ampYRad: 0, axisRad: p.scan_axis_deg * DEG },
    };
  }
  return {
    center: at, fastest: { periodUs: periodUs ?? snakePeriod(p) },
    shape: { kind: "snake", rows: p.zigzag_rows, rowUs: p.zigzag_row_duration_us, blankUs: p.zigzag_row_blank_us, flybackUs: p.zigzag_flyback_blank_us, ampXRad: p.zigzag_amp_x * DEG, ampYRad: p.zigzag_amp_y * DEG },
  };
}

// scan-program.ts appliedScan: the windows inside the drawn sweeps.
function windowsOf(mode: Mode, p: typeof OWNER, t: ScanTiming) {
  if (mode === "ellipse") return { periodUs: 2 * t.periodUs, windows: t.sweeps.map((s) => ({ tOffsetUs: s.startUs, pulseUs: s.lengthUs })) };
  if (mode === "sawtooth") {
    const s = t.sweeps[0]!, [w0, w1] = p.saw_window;
    const start = Math.round(s.startUs + w0 * s.lengthUs);
    return { periodUs: t.periodUs, windows: [{ tOffsetUs: start, pulseUs: Math.max(1, Math.round(s.startUs + w1 * s.lengthUs) - start) }] };
  }
  const windows = [];
  for (let first = 0; first < t.sweeps.length; first += p.zigzag_batch_rows) {
    const last = t.sweeps[Math.min(t.sweeps.length, first + p.zigzag_batch_rows) - 1]!;
    windows.push({ tOffsetUs: t.sweeps[first]!.startUs, pulseUs: last.startUs + last.lengthUs - t.sweeps[first]!.startUs });
  }
  return { periodUs: t.periodUs, windows };
}

const nextSlotNs = (firstNs: bigint, periodNs: bigint, fromNs: bigint) =>
  firstNs >= fromNs ? firstNs - ((firstNs - fromNs) / periodNs) * periodNs : firstNs + ((fromNs - firstNs + periodNs - 1n) / periodNs) * periodNs;

const rig = await openRig("lifted");
const { m, sim } = rig;
m.setReadout({ L: READOUT_US, R: READOUT_US });
const center = dirOf({ x: 765, y: 590 });
const report: string[] = [];
const failures: string[] = [];
try {
  for (const mode of ["ellipse", "sawtooth", "zigzag"] as Mode[])
  for (const alternating of [false, true]) {
    const name = `${mode}${alternating ? " alternating" : ""}`;
    for (const eye of ["L", "R"] as Eye[]) m.follow(eye, { angles: center });
    await sleep(300);
    const anchorNs = steadyNowNs() + 30_000_000n;
    const drawn = {} as Record<Eye, { periodUs: number; windows: { tOffsetUs: number; pulseUs: number }[]; timing: ScanTiming }>;
    let refused: string | null = null;
    let snakePeriods: number | undefined;
    const share = OWNER.zigzag_rows * OWNER.zigzag_row_duration_us / snakePeriod(OWNER);
    for (const eye of ["L", "R"] as Eye[]) {
      // session.ts playEye: a snake refused, or short of its rows' share,
      // tries the planner's shortest period, then 1.25× stretches.
      let periodUs = snakePeriods ?? (mode === "zigzag" ? snakePeriod(OWNER) : undefined);
      for (let attempt = 0; ; attempt++) {
        if (attempt) await sleep(0);
        const last = mode !== "zigzag" || attempt >= 8;
        try {
          const t = m.scan(eye, program(mode, OWNER, center, periodUs), { phaseAnchorNs: anchorNs });
          const timing = (eye === "L" ? t.left : t.right)!;
          if (last || mode !== "zigzag" || timing.validFraction >= share) {
            drawn[eye] = { ...windowsOf(mode, OWNER, timing), timing };
            if (mode === "zigzag") snakePeriods = periodUs;
            break;
          }
          periodUs = Math.round(timing.periodUs * 1.25);
        } catch (e: any) {
          if (last || !e.shortestPeriodUs) { refused = `${eye} ${e.code} ${e.message}`; break; }
          periodUs = e.shortestPeriodUs > periodUs! ? e.shortestPeriodUs : Math.round(periodUs! * 1.25);
        }
      }
      if (refused) break;
    }
    if (refused) {
      failures.push(`${name}: refused ${refused}`);
      console.log(`${name}: REFUSED ${refused}`);
      continue;
    }
    // The cameras expose for the pulse: the simulated strobe as long as the eye's shortest window.
    for (const eye of ["L", "R"] as Eye[])
      await sim.ctl(`strobe ${eye} 30 ${Math.max(1, Math.min(...drawn[eye].windows.map((w) => w.pulseUs)) - 20)} 5`);
    const from = rig.exposures.length, f0 = rig.faults.length;
    const fromNs = steadyNowNs() + 10_000_000n;
    const ids: number[] = [];
    for (const eye of ["L", "R"] as Eye[]) {
      const { periodUs, windows } = drawn[eye];
      // Alternating: each eye exposes every other frame, the eyes out of step.
      const every = alternating ? 2 * periodUs : periodUs;
      const shift = alternating && eye === "R" ? BigInt(periodUs) * 1000n : 0n;
      windows.forEach((w, slot) => ids.push(m.expose({
        cameras: [eye], pulseUs: w.pulseUs, slot, program: 1,
        atNs: nextSlotNs(anchorNs + shift + BigInt(w.tOffsetUs) * 1000n, BigInt(every) * 1000n, fromNs), everyUs: every,
      })));
    }
    const longest = Math.max(drawn.L.periodUs, drawn.R.periodUs) * (alternating ? 2 : 1);
    await sleep(Math.max(SECONDS * 1000, longest / 1000 + 500));
    for (const id of ids) m.cancelExposure(id);
    const counts: Record<Eye, Record<string, number>> = { L: {}, R: {} };
    const reasons = new Set<string>();
    for (const r of rig.exposures.slice(from)) {
      const eye = r.cameras.find((c): c is Eye => c === "L" || c === "R");
      if (!eye || r.status === "Cancelled") continue;
      counts[eye][r.status] = (counts[eye][r.status] ?? 0) + 1;
      if (r.status !== "Ok" && r.reason) reasons.add(`${eye} ${r.status}: ${r.reason}`);
    }
    const faults = rig.faults.slice(f0).map((f) => `${f.lane ?? "-"} ${f.kind} ${f.detail}`);
    const shape = (e: Eye) => `${(drawn[e].periodUs / 1000).toFixed(1)} ms, valid ${(drawn[e].timing.validFraction * 100).toFixed(0)}%`;
    report.push(`${name}: L ${shape("L")} ${JSON.stringify(counts.L)}; R ${shape("R")} ${JSON.stringify(counts.R)}${faults.length ? ` faults ${faults.join(" | ")}` : ""}${reasons.size ? ` ${[...reasons].slice(0, 3).join("; ")}` : ""}`);
    console.log(report.at(-1));
    if (mode === "zigzag") {
      for (const eye of ["L", "R"] as Eye[])
        if (drawn[eye].timing.validFraction < share || drawn[eye].periodUs > 8e6)
          failures.push(`${name} ${eye}: ${shape(eye)}`);
      continue;
    }
    for (const eye of ["L", "R"] as Eye[]) {
      const total = Object.values(counts[eye]).reduce((a, b) => a + b, 0);
      if (!(total > 0 && counts[eye].Ok === total)) failures.push(`${name} ${eye}: ${JSON.stringify(counts[eye])}`);
    }
    if (faults.length) failures.push(`${name}: faults ${faults.join(" | ")}`);
  }
} finally {
  await rig.close();
}
assert.deepEqual(failures, []);
console.log("103-mirror-link-scans-sim: the saved ring and sawtooth fly Ok on both eyes, the snake at its first full-share period OK.");
