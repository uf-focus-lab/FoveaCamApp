// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { readDynamicsRecording } from "./recording";
import { recoverPulses, type PulseSettings } from "./clock";
import type { DynamicsSource } from "./types";

let source: DynamicsSource;
self.onmessage = async ({ data }: MessageEvent<{ id: number; request: File | number | PulseSettings }>) => {
  const { id, request } = data;
  try {
    if (typeof request === "number") {
      const raster = await source.load(request);
      postMessage({ id, result: raster }, { transfer: [raster.pixels.buffer] });
    } else if ("hz" in request) {
      postMessage({ id, result: await recoverPulses(source, request) });
    } else {
      source = await readDynamicsRecording(request);
      postMessage({ id, result: source.frames });
    }
  } catch (err) {
    postMessage({ id, error: err instanceof Error ? err.message : String(err) });
  }
};
