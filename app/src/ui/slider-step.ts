import { parseDecimal } from "./angle-units";
import { arrowDelta, clamp, round } from "./precision";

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
  const minorStride = Math.max(1, Math.ceil(8 / pixelsPerStep));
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

export function stepDigits(step: number): number {
  return decimals(clean(Math.abs(step)));
}

/** The room that a glyph keeps from the cursor's line. */
const GLYPH_GAP = 4;
/** Whether the cursor's line, 2 px wide between carets of 6 px, comes nearer to a text than that and leaves the carets alone; `texts` are spans of the track in px. */
export function cursorMeets(ratio: number, width: number, texts: readonly (readonly [left: number, right: number])[]): boolean {
  const left = Math.max(2, Math.min(Math.round(ratio * width - 1), width - 4));
  return texts.some(([from, to]) => to > from && left < to + GLYPH_GAP && left + 2 > from - GLYPH_GAP);
}

/** Typed entry → model value on the readout's precision, inside the bounds. Null when unparsable. */
export function parseSliderEntry(text: string, min: number, max: number, digits: number, bounded = true): number | null {
  const value = parseDecimal(text);
  if (value === undefined) return null;
  const rounded = Number(value.toFixed(digits));
  return bounded ? Math.min(Math.max(min, max), Math.max(Math.min(min, max), rounded)) : rounded;
}

/** Characters the readout needs for any value in range, so editing never reflows. */
export function readoutWidth(min: number, max: number, digits: number): number {
  return Math.max(min.toFixed(digits).length, max.toFixed(digits).length);
}

/** The arrow steps of a slider, from the coarsest to the finest that its digits show. */
export function arrowHint(step: number, digits: number): string {
  const steps = ["", "Shift ", "Shift+Alt "].map((keys, i) => ({ keys, step: sliderStep(step, 10 ** -i, digits) }));
  return "Arrow keys step " + steps.filter((each, i) => !i || each.step < steps[i - 1].step).map((each) => each.keys + each.step).join(", ");
}

/** The value an Up or Down key gives while typing: a step from the typed value, or from `value` when that is not in range. */
export function typedArrow(e: KeyboardEvent, text: string, value: number, range: { min: number; max: number; step: number; digits: number }): number | undefined {
  if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return undefined;
  const { min, max, step, digits } = range;
  const typed = parseDecimal(text);
  const base = typed !== undefined && typed >= min && typed <= max ? typed : value;
  return round(clamp(round(base, digits) + arrowDelta(e, step, 10 ** -digits)!, min, max), digits);
}

export function typedArrowHint(step: number, digits: number): string {
  return `Up and Down step ${step}, Shift ${clean(step * 10)}, Ctrl or Cmd ${round(10 ** -digits, digits)}`;
}

/** How a slider shows and edits a value that its track does not hold as it is. */
export type SliderEntry = { readout: string; value: number; units: string; commit: (value: number) => void;
  /** The value has the units of the track, so arrow keys step it, also while typing. */ trackUnits?: boolean;
  /** Why a typed value is not taken: the editor stays open and marked. */ refuse?: (value: number) => string | undefined };
