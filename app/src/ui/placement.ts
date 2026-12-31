export type Box = { left: number; top: number; right: number; bottom: number };
export type Size = { width: number; height: number };

/** Below the anchor, start-aligned; above it when there is no room below; always inside the viewport. */
export function placeBelow(anchor: Box, panel: Size, viewport: Size, gap = 4, margin = 4): { left: number; top: number } {
  const left = Math.max(margin, Math.min(anchor.left, viewport.width - panel.width - margin));
  const below = anchor.bottom + gap;
  const above = anchor.top - gap - panel.height;
  const top = below + panel.height + margin <= viewport.height || above < margin
    ? Math.max(margin, Math.min(below, viewport.height - panel.height - margin))
    : above;
  return { left, top };
}

/** The edge of a picture that a panel may touch: where the window ends just below it. */
const EDGE = 3;
const overlap = (a: Box, b: Box) => Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left) - EDGE)
  * Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) - EDGE);

/** Under the tile, start-aligned; where that covers a picture, the place that covers the least of all
 *  `pictures`, the tile's own counted twice. Always inside the viewport. */
export function placeByTile(tile: Box, pictures: readonly Box[], panel: Size, viewport: Size, gap = 4, margin = 4): { left: number; top: number } {
  const within = (at: number, size: number, room: number) => Math.max(margin, Math.min(at, room - size - margin));
  const across = (at: number) => within(at, panel.width, viewport.width);
  const down = (at: number) => within(at, panel.height, viewport.height);
  const lefts = [tile.left, tile.right - panel.width, tile.left - gap - panel.width, tile.right + gap,
    ...pictures.flatMap(({ left, right }) => [right + gap, left - gap - panel.width]), 0, viewport.width].map(across);
  const tops = [tile.bottom + gap, tile.top, tile.top - gap - panel.height,
    ...pictures.flatMap(({ top, bottom }) => [bottom + gap, top - gap - panel.height]), viewport.height, 0].map(down);
  const covered = (left: number, top: number) => {
    const box = { left, top, right: left + panel.width, bottom: top + panel.height };
    return pictures.reduce((sum, picture) => sum + overlap(box, picture), overlap(box, tile));
  };
  let best = { left: lefts[0]!, top: tops[0]! }, least = covered(best.left, best.top);
  for (const top of tops) for (const left of lefts) {
    const area = covered(left, top);
    if (area < least) { best = { left, top }; least = area; }
  }
  return best;
}
