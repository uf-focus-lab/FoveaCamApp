// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.

import { smoothStep, type AnglePair } from "./angular";

// Probe into the adjacent smooth span. Stay inside the finite scan.
export function boundaryJet(at: (t: number) => AnglePair, edge: number, interior: number, maxStepUs = Infinity) {
  const span = interior - edge;
  const h = Math.sign(span) * Math.min(maxStepUs, Math.abs(span) / 3, Math.max(1, Math.round(Math.abs(span) / 256)));
  const start = at(edge), one = at(edge + h), two = at(edge + 2 * h), three = at(edge + 3 * h);
  return (side: keyof AnglePair, axis: "x" | "y") => {
    const p = start[side][axis];
    const d1 = one[side][axis] - p, d2 = two[side][axis] - p, d3 = three[side][axis] - p;
    return {
      p,
      v: (18 * d1 - 9 * d2 + 2 * d3) / (6 * h),
      a: (-5 * d1 + 4 * d2 - d3) / (h * h),
    };
  };
}

export function connectToJet(jet: ReturnType<typeof boundaryJet>, duration: number, rest?: AnglePair,
                             progress = smoothStep) {
  function channel(side: keyof AnglePair, axis: "x" | "y") {
    const { p, v, a } = jet(side, axis);
    // An inferred rest pose uses the time-reversed jet for free tangent braking.
    const speed = (rest ? 1 : -1) * v * duration;
    const acceleration = a * duration ** 2;
    const endpoint = rest ? rest[side][axis] : p - speed / 2 + acceleration / 20;
    // The endpoint velocity and acceleration are independent of translation.
    return (u: number) => endpoint + (p - endpoint) * progress(u) +
      u ** 3 * (speed * (-4 + 7 * u - 3 * u * u) + acceleration * (1 - u) ** 2 / 2);
  }
  const lx = channel("left", "x"), ly = channel("left", "y");
  const rx = channel("right", "x"), ry = channel("right", "y");
  return (u: number) => ({ left: { x: lx(u), y: ly(u) }, right: { x: rx(u), y: ry(u) } });
}
