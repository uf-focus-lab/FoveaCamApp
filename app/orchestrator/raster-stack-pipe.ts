import type { PipeSpec } from "@lib/orchestrator/pipe-contract.js";
import { createBrick, type Brick } from "./brick.js";

export interface RasterStackParams {
  intervalsNs: bigint[];
  pulseWidthsUs: number[];
  ambient: boolean;
}

export interface RasterStackPipeSeam {
  advertise(spec: PipeSpec): number;
  unadvertise(pipeId: string): void;
  attach(sourcePipeId: string, pipeId: string, params: RasterStackParams): void;
  detach(pipeId: string): void;
}

export function createRasterStackPipe(
  seam: RasterStackPipeSeam,
  source: string,
  spec: PipeSpec,
  pipeId: string,
  params: RasterStackParams,
): Brick {
  return createBrick(
    seam,
    { ...spec, id: pipeId },
    () => seam.attach(source, pipeId, params),
    () => seam.detach(pipeId),
  );
}
