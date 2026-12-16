#!npx ts-node
// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
// rig: Teensy on a real serial port

import { SerialPort } from "serialport";
import {
  Device,
  Protocol,
} from "core/Controller";

type PortInfo = Awaited<ReturnType<typeof SerialPort.list>>[number];
const biasVolt = 90;
const motionDurationMs = 2_000;
const motionIntervalMs = 1;
const commandTimeoutMs = 100;
const amplitude = 170;

class CommandTimeout extends Error {
  elapsedMs: number;
  phase: string;

  constructor(elapsedMs: number, phase = "command") {
    super(`${phase} timed out after ${elapsedMs} ms`);
    this.elapsedMs = elapsedMs;
    this.phase = phase;
  }
}

async function getPort(match: Partial<PortInfo>) {
  for (const port of await SerialPort.list()) {
    if (
      Object.entries(match).every(([k, v]) => port[k as keyof PortInfo] === v)
    )
      return port;
  }
  return null;
}

function clamp(val: number, min: number, max: number) {
  return val < min ? min : val > max ? max : val;
}

function positionAt(dt: number) {
  const t = clamp(dt / motionDurationMs, 0, 1);
  if (t <= 0.25) return amplitude * (t / 0.25);
  if (t <= 0.75) return amplitude * (1 - ((t - 0.25) / 0.5) * 2);
  return -amplitude * (1 - (t - 0.75) / 0.25);
}

function summarize(samples: number[]) {
  if (!samples.length) return null;
  const min = Math.min(...samples);
  const max = Math.max(...samples);
  const mean = samples.reduce((a, b) => a + b, 0) / samples.length;
  const variance =
    samples.reduce((a, b) => a + (b - mean) ** 2, 0) / samples.length;
  return { min, max, mean, stddev: Math.sqrt(variance) };
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  phase?: string,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new CommandTimeout(ms, phase)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

const stats = {
  commitLatencyMs: [] as number[],
  iterationGapMs: [] as number[],
  commandedPosition: [] as number[],
};

function reportStats(elapsedMs: number, updates: number) {
  console.log("Motion statistics:", {
    duration_ms: elapsedMs,
    updates,
    update_rate_hz: updates / (elapsedMs / 1_000),
    commit_latency_ms: summarize(stats.commitLatencyMs),
    iteration_gap_ms: summarize(stats.iterationGapMs),
    commanded_position: summarize(stats.commandedPosition),
  });
}

async function runMotion(device: Device, v: number, timeoutMs = commandTimeoutMs) {
  const started = performance.now();
  await withTimeout(
    device.set(Protocol.Command.Pose, {
      left: Protocol.Volt.channels({ x: v, y: v }, biasVolt, amplitude),
      right: Protocol.Volt.channels({ x: -v, y: v }, biasVolt, amplitude),
    }),
    timeoutMs,
    "POSE commit ACK",
  );
  return performance.now() - started;
}

const info = await getPort({ vendorId: "16c0", productId: "0483" });
if (!info) {
  console.error("Device not found, did you plug it in?");
  process.exit(1);
}

console.log("Device found:", info);
const device = new Device(info.path);

try {
  const version = await device.verifyVersion();
  await device.set(Protocol.System.Enable, false);
  console.log("Controller:", {
    info: await device.get(Protocol.System.Info),
    version,
  });
  console.log(await device.set(Protocol.Config.Log, "INFO"));
  console.log(await device.set(Protocol.Config.Bias, Protocol.Volt.encode(biasVolt)));
  console.log(await device.set(Protocol.Config.LPF, 120));

  console.log(await device.set(Protocol.System.Enable, true));

  let updates = 0;
  let lastIterationStart: number | null = null;
  const motionStart = performance.now();
  const motionDeadline = motionStart + motionDurationMs;
  let nextTick = motionStart;

  while (performance.now() < motionDeadline) {
    const waitMs = nextTick - performance.now();
    if (waitMs > 0) await sleep(waitMs);

    const iterationStart = performance.now();
    if (iterationStart >= motionDeadline) break;

    if (lastIterationStart !== null)
      stats.iterationGapMs.push(iterationStart - lastIterationStart);
    lastIterationStart = iterationStart;

    const position = positionAt(iterationStart - motionStart);
    stats.commandedPosition.push(position);

    let response: Awaited<ReturnType<typeof runMotion>>;
    try {
      response = await runMotion(device, position);
    } catch (error) {
      if (error instanceof CommandTimeout) {
        console.log("Motion command timed out; stopping loop early.", {
          phase: error.phase,
          elapsed_ms: performance.now() - motionStart,
          updates,
          position,
        });
        break;
      }
      throw error;
    }
    stats.commitLatencyMs.push(response);
    updates++;
    nextTick += motionIntervalMs;
  }

  const motionEnd = performance.now();
  try {
    await runMotion(device, 0, 500);
  } catch (error) {
    console.log("Failed to return mirrors to origin:", error);
  }
  reportStats(motionEnd - motionStart, updates);
  console.log("Loop finished");
} catch (error) {
  console.error("Error occurred:", error);
} finally {
  try {
    await device.set(Protocol.System.Enable, false);
  } catch (error) {
    console.error("Failed to disable device:", error);
  }
  device.release();
}
