// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------

import { describe, expect, it, vi } from "vitest";
import { mirrorDragInteraction } from "@modules/mirror-link/interaction";

function setup() {
  let scanning = false;
  const actions = {
    isScanning: () => scanning,
    steer: vi.fn(),
    finishSteer: vi.fn(),
  };
  return { actions, drag: mirrorDragInteraction(actions), scan: (on: boolean) => { scanning = on; } };
}

describe("wide-view target drag completion", () => {
  it("converges once after the final idle steering update, including a click", () => {
    const { actions, drag } = setup();
    drag.update(null);
    expect(actions.finishSteer).not.toHaveBeenCalled();
    drag.update({ x: 10, y: 20 });
    drag.update({ x: 30, y: 40 });
    expect(actions.finishSteer).not.toHaveBeenCalled();
    drag.update(null);
    drag.update(null);
    expect(actions.steer.mock.calls).toEqual([[{ x: 10, y: 20 }], [{ x: 30, y: 40 }]]);
    expect(actions.finishSteer).toHaveBeenCalledTimes(1);
    expect(actions.steer.mock.invocationCallOrder[1]).toBeLessThan(actions.finishSteer.mock.invocationCallOrder[0]);

    drag.update({ x: 5, y: 6 });
    drag.update(null);
    expect(actions.finishSteer).toHaveBeenCalledTimes(2);
  });

  it("checks scan activity at release, including a scan started during the drag", () => {
    const { actions, drag, scan } = setup();
    drag.update({ x: 10, y: 20 });
    scan(true);
    drag.update(null);
    expect(actions.finishSteer).not.toHaveBeenCalled();
    scan(false);
    drag.update(null);
    expect(actions.finishSteer).not.toHaveBeenCalled();
  });

  it("cancels without convergence or accepting delayed updates", () => {
    const { actions, drag } = setup();
    drag.update({ x: 100, y: 20 });
    drag.cancel();
    drag.update(null);
    expect(actions.finishSteer).not.toHaveBeenCalled();
    drag.update({ x: 10, y: 20 });
    drag.cancel();
    // A delayed frame drag event after pointer cancellation is still part of
    // the cancelled gesture; it must not arm convergence again.
    drag.update({ x: 20, y: 30 });
    drag.update(null);
    expect(actions.steer).toHaveBeenCalledTimes(2);
    expect(actions.finishSteer).not.toHaveBeenCalled();
  });

  it("accepts the next real press when a cancelled gesture never emitted a release", () => {
    const { actions, drag } = setup();
    drag.begin();
    drag.update({ x: 100, y: 20 });
    drag.cancel();
    drag.update({ x: 30, y: 40 });
    expect(actions.steer).toHaveBeenCalledTimes(1);
    drag.begin();
    drag.update({ x: 30, y: 40 });
    drag.update(null);
    expect(actions.steer).toHaveBeenCalledWith({ x: 30, y: 40 });
    expect(actions.finishSteer).toHaveBeenCalledTimes(1);
  });
});
