import type { ChipGridRow } from "@lib/chip-grid";
export function decoderCellAt(rows: ChipGridRow[], columns: number, x: number, y: number, width: number, height: number): { row: number; column: number } | null {
  if (width <= 0 || height <= 0 || x < 0 || y < 0 || x >= width || y >= height) return null;
  const column = Math.floor(x / width * columns), row = Math.floor(y / height * rows.length);
  const value = rows[row]?.confidences[column];
  // A clipped cell can still have a visible footprint even when too little of
  // it was observed to report a confidence. Keep that footprint inspectable.
  const trace = rows[row];
  return Number.isFinite(value) && (trace?.valid?.[column] !== false || (trace.visibleFractions?.[column] ?? 0) > 0) ? { row, column } : null;
}
