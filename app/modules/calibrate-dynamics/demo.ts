// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { voltage, type Measurement } from "./analysis";
import type { DynamicsFrame, DynamicsSource } from "./types";

const width = 720, height = 448;
const durationUs = 16000;
export const demoDelay = { L: 640, R: 850 };

export function demoSettings(eye: DynamicsFrame["eye"]): Measurement {
  const horizontal = eye === "L";
  const axis = horizontal ? "x" : "y";
  return {
    axis, voltageAxis: axis, reverse: !horizontal, hz: 1000, dutyPct: 1,
    reference: { firstUs: 500, zeroPx: horizontal ? width / 2 : height / 2, pxPerVolt: horizontal ? 110 : -65 },
  };
}

function example(eye: DynamicsFrame["eye"], index: number): DynamicsFrame {
  const command = Array.from({ length: 221 }, (_, i) => {
    const us = i * 100 - 6000;
    const v = (us - 8000) / 3200 + 0.16 * Math.sin(us * Math.PI / 6000 + index);
    return { us, x: eye === "L" ? v : 0, y: eye === "R" ? v : 0 };
  });
  return { eye, visit: index + 1, marker: 0, frameSeq: index, targetId: "PWM", pass: index + 1, durationUs, command };
}

function render(frame: DynamicsFrame) {
  const { reference, voltageAxis, hz } = demoSettings(frame.eye);
  const pixels = new Uint16Array(width * height).fill(40);
  for (let t = reference!.firstUs; t < durationUs; t += 1e6 / hz) {
    const v = voltage(frame.command, t - demoDelay[frame.eye], voltageAxis)!;
    const pos = reference!.zeroPx + reference!.pxPerVolt * v;
    const cx = frame.eye === "L" ? pos : width / 2 + 0.05 * pos;
    const cy = frame.eye === "L" ? height / 2 - 0.07 * pos : pos;
    for (let y = Math.round(cy) - 9; y <= cy + 9; y++) {
      for (let x = Math.round(cx) - 9; x <= cx + 9; x++) {
        pixels[y * width + x] += Math.round(3300 * Math.exp(-((x - cx) ** 2 + (y - cy) ** 2) / 8));
      }
    }
  }
  return { width, height, max: 4095, pixels };
}

export function demoSource(): DynamicsSource {
  const frames = [0, 1, 2].flatMap(i => [example("L", i), example("R", i)]);
  return { name: "Synthetic PWM", frames, async load(i) { return render(frames[i]); } };
}
