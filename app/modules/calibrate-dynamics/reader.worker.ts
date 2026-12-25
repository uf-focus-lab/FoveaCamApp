// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { serve } from "@lib/surface/helper-port";
import { readDynamicsRecording } from "./recording";
import { recoverPulses, type PulseSettings } from "./clock";
import type { DynamicsSource } from "./types";

let source: DynamicsSource;
serve<{ id: number; request: File | number | PulseSettings }>(async ({ id, request }, reply) => {
  try {
    if (typeof request === "number") {
      const raster = await source.load(request);
      reply({ id, result: raster }, [raster.pixels.buffer]);
    } else if ("hz" in request) {
      reply({ id, result: await recoverPulses(source, request) });
    } else {
      source = await readDynamicsRecording(request);
      reply({ id, result: source.frames });
    }
  } catch (err) {
    reply({ id, error: err instanceof Error ? err.message : String(err) });
  }
});
