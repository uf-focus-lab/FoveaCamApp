import { inject, type InjectionKey } from 'vue';

export type ChartDomain = readonly [number, number];
export type ChartPoint = readonly [number, number | null];
export type ChartRect = { left: number; right: number; top: number; bottom: number; width: number; height: number };
export type ChartLayout = ChartRect & { chartWidth: number; chartHeight: number };

type ChartContext = {
  clipPath: string;
  plot: () => ChartRect;
  xDomain: () => ChartDomain;
  mapX: (value: number) => number;
  mapY: (value: number) => number;
  pointerX: (event: PointerEvent) => number | undefined;
};

export const chartContext: InjectionKey<ChartContext> = Symbol('Chart');

export function useChart() {
  const context = inject(chartContext);
  if (!context) throw new Error('Plot and PlotRange must be rendered inside Chart.');
  return context;
}
