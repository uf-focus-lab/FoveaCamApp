// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { channels, dac2volt } from "@lib/controller-codec";
import { angularPose, smoothStep } from "@modules/multi-fovea/planner/angular";
import { solvePeriodicMotion } from "@modules/multi-fovea/planner/dynamics/solver";
import { demoRig, demoTargets, SimulationClock } from "@modules/multi-fovea/planner/simulation";
import { VisitController } from "@orchestrator/visit-controller";
import { recordedPeriodicInput } from "./periodic-motion";

const tickUs = 10;
const knotUs = 100;
const originUs = 3000;

// Firmware requires a marker in every bank, so prime with a silent preamble
// in the first bank, then repeat a single cacheable cycle.
async function pack(input: ReturnType<typeof recordedPeriodicInput>, solution: ReturnType<typeof solvePeriodicMotion>,
                    startUs = originUs, silentPasses = 0) {
  const base = new SimulationClock(demoRig(), demoTargets()).next();
  if (base?.kind !== "planned") throw new Error("Expected a simulated visit");
  const { periodUs } = input;
  const endUs = periodUs * (1 + silentPasses);
  const samples = Array.from({ length: endUs / knotUs + 1 }, (_, i) => ({
    ...solution.samples[(startUs + i * knotUs) % periodUs / 50], tOffsetUs: i * knotUs,
  }));
  const markers = input.windows.map(w => ({ ...w, cameras: [...w.cameras],
    tOffsetUs: silentPasses * periodUs + (w.tOffsetUs - startUs + periodUs) % periodUs,
  })).sort((a, b) => a.tOffsetUs - b.tOffsetUs);
  const visit = { ...base, motion: { ...base.motion, samples },
    schedule: { ...base.schedule, markers, startUs: 0, endUs } };
  const points: number[][] = [];
  const pulses: number[][] = [];
  let staged = 0;
  const controller = new VisitController({
    bias: 90, dv: 170, subscribe: () => () => {},
    async send(packet) {
      const data = new DataView(packet), op = data.getUint8(0);
      if (op === 10) staged = data.getUint32(5, true);
      if (op === 11) {
        for (let i = 0; i < data.getUint8(11); i++) {
          const at = 12 + i * 20;
          if (data.getUint32(at, true) !== points.length * knotUs) throw new Error("Bad sample time");
          points.push(Array.from({ length: 8 }, (_, j) => data.getUint16(at + 4 + 2 * j, true)));
        }
      }
      if (op === 12) pulses.push([data.getUint8(10), data.getUint32(11, true), data.getUint32(15, true)]);
      if (op !== 9 && op !== 13) return packet.slice(0, 9);
      const reply = new DataView(new ArrayBuffer(64));
      reply.setUint8(0, op);
      reply.setUint8(1, 1);
      reply.setUint8(2, 16);
      reply.setUint32(4, 1, true);
      reply.setUint32(16, staged, true);
      reply.setUint16(40, 2048, true);
      reply.setUint8(42, 8);
      reply.setUint32(44, 10_000_000, true);
      return reply.buffer;
    },
  }, 1, () => {});
  await controller.stage({ ...visit, visit: 1 }, 0, 1_000_000, 100);
  const first = controller.lastUpload;
  if (silentPasses) return { first, points, pulses };
  const markersFirst = pulses.splice(0);
  await controller.stage({ ...visit, visit: 2 }, 1, 1_000_000 + periodUs, 100);
  if (JSON.stringify(pulses) !== JSON.stringify(markersFirst)) throw new Error("Mismatched cached markers");
  return { first, repeat: controller.lastUpload, points, pulses };
}

// Independent time-domain check using a bilinear discretization of the three
// Bessel factors and the mechanical pole pair. Pole units are radians/s.
function cascade(resonanceHz: number, q: number) {
  const k = 2e6 / tickUs;
  const pole = 679.6318696916858;
  const w = 2 * Math.PI * resonanceHz;
  const b = pole / (k + pole), a = (pole - k) / (pole + k);
  function section(damping: number, square: number) {
    const d = k * k + damping * k + square;
    return { b: square / d, a1: 2 * (square - k*k) / d, a2: (k*k - damping*k + square) / d };
  }
  const filters = [
    section(2 * 433.242663765, 433.242663765 ** 2 + 665.520963627 ** 2),
    section(2 * 624.69418499, 624.69418499 ** 2 + 324.774646046 ** 2),
    section(w / q, w * w),
  ];
  return (s: Float64Array, input: number) => {
    let v = b * input + s[0];
    s[0] = b * input - a * v;
    let i = 1;
    for (const f of filters) {
      const u = f.b * v;
      v = u + s[i];
      s[i] = 2 * u - f.a1 * v + s[i+1];
      s[i+1] = u - f.a2 * v;
      i += 2;
    }
    return v;
  };
}

function interpolate(a: number[], b: number[], t: number) {
  function channel(i: number) {
    const delta = b[i] - a[i];
    const step = Math.sign(delta) * Math.floor((Math.abs(delta) * t + knotUs / 2) / knotUs);
    return dac2volt(a[i] + step);
  }
  const eye = (i: number) => ({ x: channel(i) - channel(i+1), y: channel(i+2) - channel(i+3) });
  return { left: eye(0), right: eye(4) };
}

export async function simulatePeriodicWire() {
  const input = recordedPeriodicInput(), solution = solvePeriodicMotion(input);
  const { first, repeat, points, pulses } = await pack(input, solution);
  let maxSlew = 0, maxPredictionError = 0;
  const drift = new Float64Array(input.periodUs / knotUs);
  const commands = Array.from({ length: input.periodUs / tickUs }, (_, i) => {
    const t = i * tickUs, j = Math.floor(t / knotUs);
    const pose = interpolate(points[j], points[j+1], t % knotUs);
    if (t % knotUs === 0) {
      const next = interpolate(points[j+1], points[j+1], 0);
      for (const side of ["left", "right"] as const) for (const axis of ["x", "y"] as const) {
        maxSlew = Math.max(maxSlew, Math.abs(pose[side][axis] - next[side][axis]) * 1000 / knotUs);
      }
    }
    return angularPose(pose, input.A2V);
  });
  function startupErrors(startUs: number) {
    const errors = [0, 0, 0];
    const first = (startUs + input.periodUs - originUs) % input.periodUs / tickUs;
    for (const eye of ["L", "R"] as const) {
      const model = input.models[eye], side = eye === "L" ? "left" : "right";
      const x = cascade(model.x.resonanceHz, model.x.q), y = cascade(model.y.resonanceHz, model.y.q);
      const sx = new Float64Array(7), sy = new Float64Array(7);
      for (let i = 0; i < commands.length * 5; i++) {
        x(sx, commands[first][side].x);
        y(sy, commands[first][side].y);
      }
      for (let pass = 0; pass < errors.length; pass++) for (let i = 0; i < commands.length; i++) {
        const j = (first + i) % commands.length;
        const u = commands[j][side], px = x(sx, u.x), py = y(sy, u.y);
        const t = j * tickUs;
        if (t % 50 !== 0 || !pulses.some(([, start, width]) => t >= start && t < start + width)) continue;
        const target = solution.samples[(t + originUs) % input.periodUs / 50].predictedAngles[side];
        errors[pass] = Math.max(errors[pass], Math.hypot(px - target.x, py - target.y));
      }
    }
    return errors;
  }
  for (const eye of ["L", "R"] as const) {
    const model = input.models[eye], side = eye === "L" ? "left" : "right";
    const x = cascade(model.x.resonanceHz, model.x.q), y = cascade(model.y.resonanceHz, model.y.q);
    const sx = new Float64Array(7), sy = new Float64Array(7);
    for (let i = 0; i < 5; i++) {
      for (const command of commands) { x(sx, command[side].x); y(sy, command[side].y); }
    }
    for (let i = 0; i < commands.length; i++) {
      const u = commands[i][side], px = x(sx, u.x), py = y(sy, u.y);
      const t = i * tickUs;
      if (t % 50 !== 0) continue;
      const target = solution.samples[(t + originUs) % input.periodUs / 50].predictedAngles[side];
      maxPredictionError = Math.max(maxPredictionError, Math.hypot(px - target.x, py - target.y));
      if (t % knotUs !== 0) continue;
      // Ordinary queue starvation holds at the bank boundary. A fault can
      // instead latch an intermediate command, with the filter still moving.
      const hx = sx.slice(), hy = sy.slice();
      let travel = 0;
      for (let j = 0; j < commands.length; j++) {
        travel = Math.max(travel, (x(hx, u.x) - px) ** 2 + (y(hy, u.y) - py) ** 2);
      }
      const index = (t + originUs) % input.periodUs / knotUs;
      drift[index] = Math.max(drift[index], Math.sqrt(travel));
    }
  }
  // Retain 2 ms on both sides of the splice for trigger and strobe service.
  const gaps = input.windows.map((window, i) => {
    const prev = input.windows.at(i-1)!;
    const start = (prev.tOffsetUs + prev.pulseUs) % input.periodUs + 2000;
    let best = start;
    for (let t = start; t <= window.tOffsetUs - 2000; t += knotUs) {
      if (drift[t / knotUs] < drift[best / knotUs]) best = t;
    }
    return { startUs: best, drift: drift[best / knotUs], startup: startupErrors(best) };
  });
  const best = gaps.reduce((a,b) => a.drift < b.drift ? a : b);
  const primed = await pack(input, solution, best.startUs, 1);
  return { first, repeat, points, pulses, maxSlew, maxPredictionError, gaps, best, primed,
    maxTravelAfterHold: Math.max(...drift), maxTravelAtBoundary: drift[originUs / knotUs], startup: startupErrors(originUs) };
}

// Isolated 100 Hz orbit, unlike a multi-target bank that anticipates a transfer.
export function simulateOrbitStop(durationUs: number) {
  const input = recordedPeriodicInput(), periodUs = 10_000, radius = 0.1 * Math.PI / 180;
  const samples = Array.from({ length: 200 }, (_, i) => {
    const phase = 2 * Math.PI * i / 200;
    const p = { x: radius * Math.cos(phase), y: radius * Math.sin(phase) };
    return { tOffsetUs: i * 50, angles: { left: p, right: p } };
  });
  const windows = [{ tOffsetUs: 0, pulseUs: periodUs, cameras: ["L" as const] }];
  const orbit = solvePeriodicMotion({ ...input, periodUs, samples, windows }).samples;
  const knots: number[][] = [];
  for (let t = -100_000; t <= 50_000; t += knotUs) {
    const phase = (t + 100_000) % periodUs;
    const p = orbit[(!durationUs && t > 0 ? 0 : phase) / 50].angles.left;
    const scale = t <= 0 || !durationUs ? 1 : 1 - smoothStep(Math.min(1, t / durationUs));
    const volts = input.A2V.L({ x: p.x * scale, y: p.y * scale });
    knots.push([...channels(volts, 90, 170), ...channels({ x: 0, y: 0 }, 90, 170)]);
  }
  const model = input.models.L, x = cascade(model.x.resonanceHz, model.x.q), y = cascade(model.y.resonanceHz, model.y.q);
  const sx = new Float64Array(7), sy = new Float64Array(7);
  const end = angularPose(interpolate(knots.at(-1)!, knots.at(-1)!, 0), input.A2V).left;
  let maxTravel = 0, settledUs = 0, maxSlew = 0, x0 = 0, y0 = 0;
  for (let i = 0; i < knots.length - 1; i++) {
    const a = knots[i], b = knots[i + 1];
    const u = interpolate(a, b, 0).left, v = interpolate(a, b, knotUs).left;
    maxSlew = Math.max(maxSlew, Math.max(Math.abs(u.x - v.x), Math.abs(u.y - v.y)) * 1000 / knotUs);
    for (let j = 0; j < knotUs; j += tickUs) {
      const t = i * knotUs + j - 100_000;
      const p = angularPose(interpolate(a, b, j), input.A2V).left;
      const px = x(sx, p.x), py = y(sy, p.y);
      if (t < 0) continue;
      if (t === 0) { x0 = px; y0 = py; }
      maxTravel = Math.max(maxTravel, Math.hypot(px - x0, py - y0));
      if (Math.hypot(px - end.x, py - end.y) > radius * .05) settledUs = t + tickUs;
    }
  }
  return { maxTravel, settledUs, maxSlew };
}
