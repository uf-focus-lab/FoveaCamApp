import type { PipeSpec } from "@lib/orchestrator/pipe-contract.js";
import { createBrick, type Brick } from "./brick.js";

export interface AlternatingPipeSeam {
  advertise(spec: PipeSpec): number;
  unadvertise(pipeId: string): void;
  attach(sourcePipeId: string, pipeId: string, periodNs: bigint): void;
  detach(pipeId: string): void;
}

export function createAlternatingPipe(
  seam: AlternatingPipeSeam,
  source: string,
  spec: PipeSpec,
  pipeId: string,
  periodNs: bigint,
): Brick {
  return createBrick(
    seam,
    { ...spec, id: pipeId },
    () => seam.attach(source, pipeId, periodNs),
    () => seam.detach(pipeId),
  );
}
