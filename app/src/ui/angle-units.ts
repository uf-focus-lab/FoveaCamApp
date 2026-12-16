export type AngleUnit = 'rad' | 'deg';

export function isAngleUnit(unit: string | undefined): unit is AngleUnit {
  return unit === 'rad' || unit === 'deg';
}

export function otherAngleUnit(unit: AngleUnit): AngleUnit {
  return unit === 'rad' ? 'deg' : 'rad';
}

export function convertAngle(value: number, from: AngleUnit, to: AngleUnit): number {
  if (from === to) return value;
  return value * (from === 'rad' ? 180 / Math.PI : Math.PI / 180);
}

export function angleDisplayDigits(digits: number, from: AngleUnit, to: AngleUnit): number {
  const quantum = convertAngle(10 ** -digits, from, to);
  return Math.max(digits, Math.ceil(-Math.log10(quantum)));
}

export function parseDecimal(text: string): number | undefined {
  const value = text.trim();
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value)) return undefined;
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}
