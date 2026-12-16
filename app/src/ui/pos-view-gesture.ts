import { clamp } from './precision';

export type Position = { x: number; y: number };

export type RelativeDrag = {
  anchor: Position;
  origin: Position;
  previous: Position;
  demanded: Position;
  gain: number;
};

export function beginRelativeDrag(pointer: Position, target: Position, gain: number): RelativeDrag {
  return { anchor: pointer, origin: target, previous: pointer, demanded: target, gain };
}

export function moveRelativeDrag(drag: RelativeDrag, pointer: Position, gain: number, unitsPerPixel: Position, limit: number): RelativeDrag {
  // Use the last command and sample to keep a gain change continuous while
  // leaving the origin fixed throughout a constant-gain segment.
  const { anchor, origin } = gain === drag.gain ? drag : beginRelativeDrag(drag.previous, drag.demanded, gain);
  const demanded = {
    x: clamp(origin.x + (pointer.x - anchor.x) * unitsPerPixel.x * gain, -limit, limit),
    y: clamp(origin.y + (pointer.y - anchor.y) * unitsPerPixel.y * gain, -limit, limit),
  };
  return { anchor, origin, previous: pointer, demanded, gain };
}
