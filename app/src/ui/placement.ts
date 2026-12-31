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
const shared = (a: Box, b: Box) => [Math.min(a.right, b.right) - Math.max(a.left, b.left) - EDGE, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) - EDGE]
  .map((length) => Math.max(0, length)) as [number, number];
const area = (a: Box, b: Box) => { const [width, height] = shared(a, b); return width * height; };
/** How far `a` reaches into `b`. */
const depth = (a: Box, b: Box) => Math.min(...shared(a, b));

/** How far beside its tile a panel may stand to clear an action wider than the tile. */
const REACH = 48;

/** Under or beside its own `tile`: start-aligned under it where that covers nothing. It never
 *  covers another of the `kept` (pictures, actions) where a place without them exists; only then the least of
 *  its own picture, which for a low window is the lower edge. Before that it takes its `narrowest` width where
 *  that stands on free ground. Always inside the viewport. */
export function placeByTile(tile: Box, kept: readonly Box[], panel: Size, viewport: Size, narrowest = panel.width, gap = 4, margin = 4): { left: number; top: number; width?: number } {
  const others = kept.filter((box) => box.left !== tile.left || box.top !== tile.top || box.right !== tile.right || box.bottom !== tile.bottom);
  const within = (at: number, size: number, room: number) => Math.max(margin, Math.min(at, room - size - margin));
  const lefts = [tile.left, tile.right - panel.width, tile.left - gap - panel.width, tile.right + gap,
    ...others.flatMap(({ left, right }) => [left - gap - panel.width, right + gap])].map((at) => within(at, panel.width, viewport.width));
  const tops = [tile.bottom + gap, tile.top, tile.top - gap - panel.height,
    ...others.flatMap(({ top, bottom }) => [bottom + gap, top - gap - panel.height])].map((at) => within(at, panel.height, viewport.height));
  let best = { left: lefts[0]!, top: tops[0]! }, least = [Infinity, Infinity];
  for (const top of tops) for (const left of lefts) {
    const box = { left, top, right: left + panel.width, bottom: top + panel.height };
    if (left > tile.right + REACH || box.right < tile.left - REACH || top > tile.bottom + gap || box.bottom < tile.top - gap) continue;
    const foreign = others.reduce((sum, other) => sum + area(box, other), 0), own = depth(box, tile);
    if (foreign < least[0]! || foreign === least[0] && own < least[1]!) { best = { left, top }; least = [foreign, own]; }
  }
  if (least[0]! + least[1]! === 0 || narrowest >= panel.width) return best;
  const narrow = placeByTile(tile, kept, { width: narrowest, height: panel.height }, viewport, narrowest, gap, margin);
  const box = { ...narrow, right: narrow.left + narrowest, bottom: narrow.top + panel.height };
  return kept.some((other) => area(box, other) > 0) || area(box, tile) > 0 ? best : { ...narrow, width: narrowest };
}
