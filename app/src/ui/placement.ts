type Box = { left: number; top: number; right: number; bottom: number };
type Size = { width: number; height: number };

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
