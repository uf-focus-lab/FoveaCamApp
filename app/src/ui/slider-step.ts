/** Shared, zero-anchored slider grid. Modifiers retain their existing 0.1 scale. */
export function modifierScale(e: { ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean }): number {
  return 10 ** -[e.ctrlKey, e.metaKey, e.altKey, e.shiftKey].filter(Boolean).length;
}

const clean = (v: number) => Number(v.toPrecision(15));
const decimals = (v: number) => {
  const [mantissa, exponent = "0"] = v.toString().split("e");
  return Math.max(0, (mantissa.split(".")[1]?.length ?? 0) - Number(exponent));
};

/** Restrict to values representable by the readout as well as the step grid. */
export function sliderStep(step: number, scale = 1, maxFractionDigits?: number): number {
  const base = clean(Math.abs(step) * scale);
  if (!(base > 0) || !Number.isFinite(base)) return 0;
  if (maxFractionDigits === undefined) return base;
  const digits = Math.max(0, Math.min(12, Math.floor(maxFractionDigits)));
  const precision = Math.min(12, Math.max(decimals(base), digits));
  const factor = 10 ** precision;
  let a = Math.round(base * factor);
  let b = 10 ** (precision - digits);
  const originalA = a, originalB = b;
  while (b) [a, b] = [b, a % b];
  return clean((originalA / a) * originalB / factor);
}

export function snapSlider(value: number, step: number): number {
  return step > 0 ? clean(Math.round(value / step) * step) : value;
}

/** First grid point in the requested direction; aligned values move one step. */
export function arrowSlider(value: number, step: number, direction: number): number {
  if (!(step > 0)) return value;
  const quotient = value / step;
  const near = Math.round(quotient);
  const aligned = Math.abs(quotient - near) <= Number.EPSILON * Math.max(1, Math.abs(quotient)) * 8;
  const index = aligned ? near + Math.sign(direction)
    : direction > 0 ? Math.ceil(quotient) : Math.floor(quotient);
  return clean(index * step);
}

/** Sample the same grid for display, skipping whole steps to avoid crowded ticks. */
export function sliderTicks(min: number, max: number, step: number, width: number, showMinor: boolean) {
  const span = Math.abs(max - min);
  if (!(span > 0 && step > 0 && width > 0) || ![span, step, width].every(Number.isFinite)) return [];

  // Round the quotient to account for a decimal bound lying exactly on the grid.
  const first = Math.ceil(clean(Math.min(min, max) / step));
  const last = Math.floor(clean(Math.max(min, max) / step));
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last)) return [];

  const pixelsPerStep = (step / span) * width;
  const minorStride = Math.max(1, Math.ceil(5 / pixelsPerStep));
  const majorCadence = Math.min(5, Math.max(1, Math.floor((last - first) / 2)));
  const majorStride = minorStride * Math.max(majorCadence, Math.ceil(24 / (minorStride * pixelsPerStep)));
  const stride = showMinor ? minorStride : majorStride;
  if (!Number.isSafeInteger(stride)) return [];

  const marks = [];
  for (let index = Math.ceil(first / stride) * stride; index <= last; index += stride) {
    marks.push({ value: clean(index * step), major: index % majorStride === 0 });
  }
  return marks;
}
