// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Dense linear algebra on row-major Float64Arrays, for the calibration solvers.

const { sqrt, abs, hypot } = Math;

/** a = L Lᵀ in place, L in the lower triangle. A pivot that is not positive gives NaN. */
export function cholesky(a: Float64Array, n: number): void {
  for (let j = 0; j < n; j++) {
    const jj = j * n;
    let d = a[jj + j]!;
    for (let k = 0; k < j; k++) d -= a[jj + k]! ** 2;
    d = a[jj + j] = sqrt(d);
    for (let i = j + 1; i < n; i++) {
      const ii = i * n;
      let s = a[ii + j]!;
      for (let k = 0; k < j; k++) s -= a[ii + k]! * a[jj + k]!;
      a[ii + j] = s / d;
    }
  }
}

/** L y = b in place, for `m` right sides stored as the columns of b (n x m). */
export function forward(L: Float64Array, n: number, b: Float64Array, m = 1): void {
  for (let i = 0; i < n; i++) {
    for (let k = 0; k < i; k++) {
      const l = L[i * n + k]!;
      if (l !== 0) for (let j = 0; j < m; j++) b[i * m + j]! -= l * b[k * m + j]!;
    }
    const d = 1 / L[i * n + i]!;
    for (let j = 0; j < m; j++) b[i * m + j]! *= d;
  }
}

/** Lᵀ x = b in place. */
export function backward(L: Float64Array, n: number, b: Float64Array): void {
  for (let i = n - 1; i >= 0; i--) {
    let s = b[i]!;
    for (let k = i + 1; k < n; k++) s -= L[k * n + i]! * b[k]!;
    b[i] = s / L[i * n + i]!;
  }
}

/** A symmetric positive definite matrix, factored after its diagonal is scaled to 1. */
export class Definite {
  private readonly L: Float64Array;
  private readonly scale: Float64Array;
  constructor(a: Float64Array, readonly n: number) {
    const s = this.scale = Float64Array.from({ length: n }, (_, i) => 1 / sqrt(a[i * n + i]!));
    this.L = a.map((v, k) => v * s[(k / n) | 0]! * s[k % n]!);
    cholesky(this.L, n);
  }
  /** a⁻¹ b */
  solve(b: ArrayLike<number>): Float64Array {
    const x = Float64Array.from({ length: this.n }, (_, i) => b[i]! * this.scale[i]!);
    forward(this.L, this.n, x); backward(this.L, this.n, x);
    return x.map((v, i) => v * this.scale[i]!);
  }
  inverse(): Float64Array {
    const { n, scale } = this, half = new Float64Array(n * n), out = new Float64Array(n * n);
    for (let i = 0; i < n; i++) half[i * n + i] = scale[i]!;
    forward(this.L, n, half, n);
    for (let k = 0; k < n; k++)
      for (let i = 0; i <= k; i++) {
        const h = half[k * n + i]!;
        for (let j = 0; j <= i; j++) out[i * n + j]! += h * half[k * n + j]!;
      }
    for (let i = 0; i < n; i++) for (let j = 0; j < i; j++) out[j * n + i] = out[i * n + j]!;
    return out;
  }
}

/** The unit vector x with the smallest |a x|, a given by its `n` columns, by one-sided Jacobi rotations. */
export function smallestSingularVector(columns: Float64Array[]): number[] {
  const n = columns.length, a = columns.map(c => c.slice()), v = a.map((_, i) => a.map((_, j) => (i === j ? 1 : 0)));
  const inner = (p: ArrayLike<number>, q: ArrayLike<number>) => { let s = 0; for (let k = 0; k < p.length; k++) s += p[k]! * q[k]!; return s; };
  for (let sweep = 0, turned = true; turned && sweep < 60; sweep++) {
    turned = false;
    for (let p = 0; p < n; p++)
      for (let q = p + 1; q < n; q++) {
        const pq = inner(a[p]!, a[q]!), pp = inner(a[p]!, a[p]!), qq = inner(a[q]!, a[q]!);
        if (abs(pq) <= 1e-15 * sqrt(pp * qq)) continue;
        turned = true;
        const theta = (qq - pp) / (2 * pq), t = (theta < 0 ? -1 : 1) / (abs(theta) + hypot(theta, 1)), c = 1 / hypot(t, 1), s = t * c;
        for (const m of [a, v] as { [k: number]: number }[][])
          for (let k = 0, x = m[p]!, y = m[q]!, size = m === a as unknown ? a[p]!.length : n; k < size; k++) { const w = x[k]!; x[k] = c * w - s * y[k]!; y[k] = s * w + c * y[k]!; }
      }
  }
  const size = a.map(c => inner(c, c));
  return v[size.indexOf(Math.min(...size))]!;
}

/** min |rows · X − targets| by Householder reflections; X has one row per column of `rows`. */
export function leastSquares(rows: readonly number[][], targets: readonly number[][]): number[][] {
  const a = rows.map((r, i) => [...r, ...targets[i]!]), n = rows[0]!.length, w = a[0]!.length;
  // Columns of size 1, or the small powers of an angle would drown.
  const size = Array.from({ length: n }, (_, j) => hypot(...a.map(r => r[j]!)) || 1);
  for (const r of a) for (let j = 0; j < n; j++) r[j]! /= size[j]!;
  for (let j = 0; j < n; j++) {
    let norm = 0;
    for (let i = j; i < a.length; i++) norm += a[i]![j]! ** 2;
    norm = sqrt(norm) * (a[j]![j]! < 0 ? 1 : -1);
    const h = a.slice(j).map(r => r[j]!);
    h[0]! -= norm;
    const beta = 2 / h.reduce((sum, x) => sum + x * x, 0);
    for (let c = j; c < w; c++) {
      let s = 0;
      for (let i = 0; i < h.length; i++) s += h[i]! * a[i + j]![c]!;
      s *= beta;
      for (let i = 0; i < h.length; i++) a[i + j]![c]! -= s * h[i]!;
    }
  }
  const out = Array.from({ length: n }, () => new Array<number>(w - n).fill(0));
  for (let c = 0; c < w - n; c++)
    for (let i = n - 1; i >= 0; i--) {
      let s = a[i]![n + c]!;
      for (let k = i + 1; k < n; k++) s -= a[i]![k]! * out[k]![c]!;
      out[i]![c] = s / a[i]![i]!;
    }
  return out.map((r, i) => r.map(v => v / size[i]!));
}

export function median(values: Iterable<number>): number {
  const sorted = Float64Array.from(values).sort(), middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}
