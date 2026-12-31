// One rule per quantity, so the same value reads the same in every window.
// Render the results with `font-variant-numeric: tabular-nums`.

const EMPTY = "—";

function fixed(value: number, digits: number): string {
  const text = value.toFixed(digits);
  return Number(text) === 0 ? (0).toFixed(digits) : text;
}

function significant(value: number, digits: number): string {
  if (value === 0) return "0";
  const decimals = Math.max(0, digits - 1 - Math.floor(Math.log10(Math.abs(Number(value.toPrecision(digits))))));
  return fixed(value, decimals);
}

const finite = (value: number | null | undefined): value is number =>
  value != null && Number.isFinite(value);

/** `2026-11-21 17:26`, local; text that is no date stays as it is. */
export function formatDateTime(when: number | string | null | undefined): string {
  if (when == null || when === "") return EMPTY;
  const at = new Date(when), two = (n: number) => String(n).padStart(2, "0");
  if (Number.isNaN(at.getTime())) return String(when);
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}`;
}

export function formatVolts(volts: number | null | undefined): string {
  return finite(volts) ? fixed(volts, 1) + " V" : EMPTY;
}

export function formatAngle(radians: number | null | undefined): string {
  return finite(radians) ? fixed((radians * 180) / Math.PI, 2) + "°" : EMPTY;
}

/** Three significant digits; millimetres below one metre. */
export function formatDepth(metres: number | null | undefined): string {
  if (!finite(metres)) return EMPTY;
  return Math.abs(metres) < 1 ? significant(metres * 1000, 3) + " mm" : significant(metres, 3) + " m";
}

export function formatRate(hz: number | null | undefined): string {
  return finite(hz) ? significant(hz, 3) + " Hz" : EMPTY;
}

export function formatGain(db: number | null | undefined): string {
  return finite(db) ? fixed(db, 1) + " dB" : EMPTY;
}
