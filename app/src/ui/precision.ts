export function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

export function wrap(value: number, min: number, max: number) {
  const span = max - min;
  return value >= min && value < max ? value : min + ((value - min) % span + span) % span;
}

export function round(value: number, digits: number) {
  return Number(value.toFixed(digits));
}

export function arrowDelta(event: KeyboardEvent, step: number, fineStep: number) {
  const direction = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1 }[event.key];
  if (direction === undefined) return undefined;
  return direction * (event.ctrlKey || event.metaKey ? fineStep : event.shiftKey ? step * 10 : step);
}
