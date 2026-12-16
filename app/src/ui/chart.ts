import { inject, type InjectionKey } from "vue";

export type Domain = readonly [number, number];
export type Sample = readonly [number, number | null];
export type PlotRect = { left: number; right: number; top: number; bottom: number; width: number; height: number };

export type ChartContext = {
  clipPath: string;
  plot: () => PlotRect;
  x: (value: number) => number;
  y: (value: number) => number;
};

export const chartContext: InjectionKey<ChartContext> = Symbol("UiChart");

export function useChart(): ChartContext {
  const context = inject(chartContext);
  if (!context) throw new Error("Plot and PlotRange must be rendered inside UiChart");
  return context;
}

/** A usable domain: finite, and widened around a constant value. */
export function normalizeDomain([a, b]: Domain): Domain {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return [0, 1];
  if (a === b) return [a - 0.5, b + 0.5];
  return [a, b];
}

/** Ticks on a 1, 2 or 5 × 10ⁿ grid, about `count` intervals across the domain. */
export function niceTicks([a, b]: Domain, count: number): number[] {
  const lo = Math.min(a, b), hi = Math.max(a, b);
  const raw = (hi - lo) / Math.max(1, count);
  if (!(raw > 0) || !Number.isFinite(raw)) return [];
  const power = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].find((n) => n * power >= raw * (1 - 1e-9))! * power;
  const ticks: number[] = [];
  for (let i = Math.ceil(lo / step - 1e-9); i * step <= hi + step * 1e-9; i++) ticks.push(Number((i * step).toPrecision(12)) || 0);
  return ticks;
}

export function tickLabel(value: number): string {
  return String(Number(value.toPrecision(6)) || 0);
}

/** Approximate width of 10 px tabular digits. */
export const labelWidth = (text: string) => text.length * 6.2;

/** Splits samples into drawable runs at gaps; a run of one sample is a dot. */
export function sampleRuns(samples: readonly Sample[]): (readonly [number, number])[][] {
  const runs: (readonly [number, number])[][] = [];
  let run: (readonly [number, number])[] = [];
  for (const [x, y] of samples) {
    if (y === null || !Number.isFinite(x) || !Number.isFinite(y)) {
      if (run.length) runs.push(run);
      run = [];
    } else run.push([x, y]);
  }
  if (run.length) runs.push(run);
  return runs;
}
