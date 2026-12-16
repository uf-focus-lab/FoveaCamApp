import { shallowRef } from 'vue';

export type Position = { left: number; top: number; width: number; height: number };
export type Mode = 'inline' | 'floating' | 'maximized' | 'minimized';
type SizeLimits = { minimumWidth: number; minimumHeight: number; maximumHeight: number };
export type WindowState = {
  mode: Mode;
  restoreMode: Exclude<Mode, 'minimized'>;
  beforeMaximize: 'inline' | 'floating';
  position: Position;
  layer: number;
  pinned?: boolean;
  inspector?: SizeLimits & { snapshotId: number };
};

export function stackingLayer(state: WindowState) {
  return state.layer + (state.pinned ? 10_000_000 : 0);
}

export const activeDemo = shallowRef<symbol>();
let nextLayer = 0;
let nextGeneration = 0;
export const raise = () => ++nextLayer;
export const generation = () => String(++nextGeneration);
export const padding = 16;

const minimumWidth = 320;
const minimumHeight = 200;
export const resizeEdges = ['n', 'e', 's', 'w', 'ne', 'se', 'sw', 'nw'] as const;
export type ResizeEdge = typeof resizeEdges[number];

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(value, max));
}

export function viewportBounds() {
  // Retain room for the window even if the layout viewport is very small.
  const width = document.documentElement.clientWidth;
  const height = document.documentElement.clientHeight;
  const x = Math.min(padding, Math.floor(width / 4));
  const y = Math.min(padding, Math.floor(height / 4));
  return { left: x, top: y, right: width - x, bottom: height - y };
}

export function fitFloatingWindow(position: Position, limits?: SizeLimits): Position {
  const bounds = viewportBounds();
  const availableWidth = bounds.right - bounds.left;
  const availableHeight = bounds.bottom - bounds.top;
  const maxHeight = Math.min(limits?.maximumHeight ?? availableHeight, availableHeight);
  const width = clamp(position.width, Math.min(limits?.minimumWidth ?? minimumWidth, availableWidth), availableWidth);
  const height = clamp(position.height, Math.min(limits?.minimumHeight ?? minimumHeight, maxHeight), maxHeight);
  return {
    left: clamp(position.left, bounds.left, bounds.right - width),
    top: clamp(position.top, bounds.top, bounds.bottom - height),
    width,
    height,
  };
}

export function resizeFloatingWindow(position: Position, edge: ResizeEdge, dx: number, dy: number,
  limits?: SizeLimits): Position {
  const bounds = viewportBounds();
  const minWidth = Math.min(limits?.minimumWidth ?? minimumWidth, bounds.right - bounds.left);
  const maxHeight = Math.min(limits?.maximumHeight ?? Infinity, bounds.bottom - bounds.top);
  const minHeight = Math.min(limits?.minimumHeight ?? minimumHeight, maxHeight);
  let { left, top, width, height } = position;
  const right = left + width;
  if (edge.includes('w')) {
    left = clamp(left + dx, bounds.left, right - minWidth);
    width = right - left;
  }
  if (edge.includes('e')) width = clamp(width + dx, minWidth, bounds.right - left);
  if (edge.includes('n')) {
    // After widening during a corner drag, the latest row minimum can need
    // more space than the original vertical anchor leaves available.
    const bottom = Math.max(top + height, bounds.top + minHeight);
    top = clamp(top + dy, Math.max(bounds.top, bottom - maxHeight), bottom - minHeight);
    height = bottom - top;
  }
  if (edge.includes('s')) {
    top = Math.min(top, bounds.bottom - minHeight);
    height = clamp(height + dy, minHeight, Math.min(maxHeight, bounds.bottom - top));
  }
  return { left, top, width, height };
}
