// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------

type Point = { x: number; y: number };

/** StreamView's interaction events only: telemetry/state changes never enter
 * this handler. Converge once on an idle target
 * release. The session repeats the scan guard when it receives finishSteer. */
export function mirrorDragInteraction(actions: {
  isScanning(): boolean;
  steer(point: Point): void;
  finishSteer(): void;
}) {
  let dragging = false;
  let cancelled = false;
  const reset = () => {
    dragging = false;
  };
  const cancel = () => {
    cancelled = true;
    reset();
  };
  return {
    /** A real press starts a new gesture even when pointer cancellation never
     * produced StreamView's usual null release event. */
    begin(): void {
      reset();
      cancelled = false;
    },
    update(point: Point | null): void {
      if (!point) {
        const finish = dragging && !cancelled && !actions.isScanning();
        reset();
        cancelled = false;
        if (finish) actions.finishSteer();
        return;
      }
      if (cancelled) return;
      dragging = true;
      const px = { x: point.x, y: point.y };
      actions.steer(px);
    },
    cancel,
  };
}
