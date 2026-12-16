// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { Pos } from "@lib/controller-codec";

type Row = Float64Array;
export type Fit = { normal: Row[]; rhs: Row };

export function dot(x: Row, y: Row) {
  let sum = 0;
  for (let i = 0; i < x.length; i++) sum += x[i] * y[i];
  return sum;
}

// Reuse the same Cholesky factors for every added slew constraint.
function factor(matrix: Row[]) {
  const lower = matrix.map(row => row.slice());
  for (let i = 0; i < lower.length; i++) {
    for (let j = 0; j <= i; j++) {
      let value = lower[i][j];
      for (let k = 0; k < j; k++) value -= lower[i][k] * lower[j][k];
      if (i === j && !(value > 0)) throw new Error("Singular periodic motion fit");
      lower[i][j] = i === j ? Math.sqrt(value) : value / lower[j][j];
    }
  }
  return (rhs: Row) => {
    const x = rhs.slice();
    for (let i = 0; i < x.length; i++) {
      for (let j = 0; j < i; j++) x[i] -= lower[i][j] * x[j];
      x[i] /= lower[i][i];
    }
    for (let i = x.length - 1; i >= 0; i--) {
      for (let j = i + 1; j < x.length; j++) x[i] -= lower[j][i] * x[j];
      x[i] /= lower[i][i];
    }
    return x;
  };
}

export function constrainedFit(x: Fit, y: Fit, slopes: Row[], dx: Pos, dy: Pos, limit: number) {
  const solveX = factor(x.normal), solveY = factor(y.normal);
  const freeX = solveX(x.rhs), freeY = solveY(y.rhs);
  const cx = freeX.slice(), cy = freeY.slice();
  const active: { ax: Row; ay: Row; px: Row; py: Row; excess: number; weight: number }[] = [];
  for (let iteration = 0; iteration < 150; iteration++) {
    let worst = limit + 1e-6;
    let violation: { derivative: Row; axis: "x" | "y"; sign: number } | undefined;
    for (let i = 0; i < slopes.length; i++) {
      const derivative = slopes[i];
      const vx = dot(derivative, cx), vy = dot(derivative, cy);
      const sx = dx.x * vx + dy.x * vy, sy = dx.y * vx + dy.y * vy;
      const x = Math.abs(sx) > Math.abs(sy);
      const v = x ? sx : sy;
      if (Math.abs(v) > worst) {
        worst = Math.abs(v);
        violation = { derivative, axis: x ? "x" : "y", sign: Math.sign(v) };
      }
    }
    if (!violation) return { x: cx, y: cy };
    const { derivative, axis, sign } = violation;
    const ax = derivative.map(v => sign * dx[axis] * v), ay = derivative.map(v => sign * dy[axis] * v);
    active.push({ ax, ay, px: solveX(ax), py: solveY(ay),
      excess: dot(ax, freeX) + dot(ay, freeY) - limit, weight: 0 });

    // Dual active set. Drop a bound at the first zero multiplier along the step.
    while (active.length) {
      const gram = active.map(a => Float64Array.from(active, b => dot(a.ax, b.px) + dot(a.ay, b.py)));
      const next = factor(gram)(Float64Array.from(active, a => a.excess));
      let fraction = 1, drop = -1;
      for (let i = 0; i < active.length; i++) {
        if (next[i] >= 0) continue;
        const old = active[i].weight, alpha = old / (old - next[i]);
        if (alpha <= fraction) { fraction = alpha; drop = i; }
      }
      for (let i = 0; i < active.length; i++) {
        const a = active[i];
        a.weight = drop < 0 ? next[i] : Math.max(0, a.weight + fraction * (next[i] - a.weight));
      }
      if (drop < 0) break;
      active.splice(drop, 1);
    }
    cx.set(freeX);
    cy.set(freeY);
    for (const a of active) {
      for (let i = 0; i < cx.length; i++) {
        cx[i] -= a.px[i] * a.weight;
        cy[i] -= a.py[i] * a.weight;
      }
    }
  }
  throw new Error("Periodic slew fit did not converge");
}
