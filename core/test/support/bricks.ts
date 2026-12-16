import { Aravis, Pipe, Topology } from "core";
import type { Camera } from "core/Aravis";

export function brickStats(id: string) {
  return Topology.report().find((row) => row.id === id && row.kind !== "pipe")?.stats;
}

export function allBrickStats() {
  return Object.fromEntries(Topology.report().flatMap((row) =>
    row.kind === "pipe" ? [] : [[row.id, row.stats]],
  ));
}

export function cameraConverter(camera: Camera, id: string, width: number, height: number) {
  Pipe.advertise({
    id,
    pixelFormat: "RGBA8",
    dtype: "U8",
    width,
    height,
    channels: 4,
    stride: width * 4,
    bytesPerFrame: width * height * 4,
    ringDepth: 4,
  });
  Aravis.attachBrick("convert", id, { camera });
  return () => {
    Aravis.detachBrick(id);
    Pipe.drop(id);
  };
}
