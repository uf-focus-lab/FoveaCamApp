// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { Camera } from "core/Aravis";
import { readGeometry } from "@orchestrator/camera-geometry";
import { cameraNodes, type Nodes } from "@orchestrator/graph-nodes";
import { whileLocked } from "@orchestrator/until";

/** A streaming camera refuses a new format, and its buffers have the size of the old one:
 *  the format is written with no node of the camera declared, and `declare` gets them back. */
export async function changePixelFormat(camera: Camera, format: string, declare: (nodes: Nodes) => void): Promise<void> {
  declare({});
  try {
    await whileLocked(() => { camera.pixel_format = format as Camera["pixel_format"]; });
    readGeometry(camera);
  } finally {
    declare(cameraNodes(camera));
  }
}

/** Changes one at a time, in order; one whose turn comes after `closed` is not made. */
export function inTurn(closed: () => boolean) {
  let last: Promise<void> = Promise.resolve();
  return {
    run(change: () => Promise<void>): Promise<void> {
      const turn = last.then(() => closed() ? undefined : change());
      last = turn.catch(() => {});
      return turn;
    },
    /** Resolves once the change under way has ended, applied or refused. */
    ended: () => last,
  };
}
