// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The nodes that place both foveas in the wide view, composed for one
// self-calibration: undistorted wide → slice → scale, each raw fovea → scale,
// and one tile-match worker per eye on both.
// spec: docs/spec/application/calibration.md#self-calibration

import type { Rect, Size } from "core/Geometry";
import { ConnectorError, connectorError } from "@lib/connector/types";
import { EYES, type Eye } from "@lib/eyes";
import { nodeId } from "@lib/orchestrator/graph-contract";
import { WIDE_SCALE, type TileMatchAnswer, type TileMatchRequest } from "@lib/tile-match";
import type { CalibratedTriple } from "@orchestrator/calibration";
import { registerGraphWiring } from "@orchestrator/graph-topology";
import { createNeedleScale, createStripScale } from "@orchestrator/match-chain";
import type { PipeBroker } from "@orchestrator/pipe-session";
import type { ScalePipeSeam } from "@orchestrator/scale-pipe";
import { DisposerBag } from "@orchestrator/session-resources";
import { createSlicePipe, type SlicePipeSeam } from "@orchestrator/slice-pipe";
import type { TileMatchSetup } from "@orchestrator/tile-match-kernel";
import { advertiseUndistortPipe, retireUndistortPipe, type UndistortPipeSeam } from "@orchestrator/undistort-pipe";
import { createVisionWorker, type VisionWorkerHandle } from "@orchestrator/vision-worker-host";
import { visionPipeInput } from "@orchestrator/vision-worker-protocol";
import type { MatchAsk } from "./self-calibrate";

export interface MatcherSeams {
  undistort: UndistortPipeSeam;
  slice: SlicePipeSeam;
  scale: ScalePipeSeam;
}

/** Wide px kept around a search, beyond the fovea's own half size. */
const MARGIN = 24;
const ANSWER_TIMEOUT_MS = 10_000;

/** The wide block that holds both eyes' searches, whole px inside the frame. */
export function searchRect(looks: readonly TileMatchRequest["look"][], half: Size, wide: Size): Rect {
  const low = (axis: "x" | "y", reach: number) => Math.max(0, Math.floor(Math.min(...looks.map(l => l[axis][0])) - reach - MARGIN));
  const high = (axis: "x" | "y", reach: number, end: number) => Math.min(end, Math.ceil(Math.max(...looks.map(l => l[axis][1])) + reach + MARGIN));
  const x = Math.min(low("x", half.width), wide.width - 1), y = Math.min(low("y", half.height), wide.height - 1);
  return { x, y, width: Math.max(1, high("x", half.width, wide.width) - x), height: Math.max(1, high("y", half.height, wide.height) - y) };
}

const frameSize = (camera: { getFeatureInt(name: string): number }): Size =>
  ({ width: camera.getFeatureInt("Width"), height: camera.getFeatureInt("Height") });

export function createTileMatcher(triple: CalibratedTriple, zoom: Record<Eye, number>, broker: PipeBroker, seams: MatcherSeams) {
  const { L, C, R } = triple.leases, cameras = { L: L.camera, R: R.camera };
  if (!triple.undistort) throw new ConnectorError("not_ready", "The wide camera has no intrinsic calibration.");
  const wide = frameSize(C.camera), serial = C.camera.serial;
  // Disposed in reverse: consumers before what they read.
  const cleanups: (() => void)[] = [];
  const close = () => {
    const bag = new DisposerBag();
    bag.push(...cleanups.splice(0).reverse());
    bag.dispose();
  };

  let epoch = 0;
  const waiting: Partial<Record<Eye, (answer: TileMatchAnswer) => void>> = {};
  const workers = {} as Record<Eye, VisionWorkerHandle>;
  const half = {
    width: Math.max(...EYES.map(eye => frameSize(cameras[eye]).width / zoom[eye])) / 2,
    height: Math.max(...EYES.map(eye => frameSize(cameras[eye]).height / zoom[eye])) / 2,
  };
  let steer: (rect: Rect) => void;

  try {
    const undistorted = advertiseUndistortPipe(seams.undistort, C.camera, triple.undistort.calibration);
    cleanups.push(() => retireUndistortPipe(seams.undistort, undistorted));
    const strip = createSlicePipe(seams.slice, undistorted, nodeId.slice(serial, "drift-strip"),
      { rect: { x: 0, y: 0, ...wide }, maxWidth: wide.width, maxHeight: wide.height });
    cleanups.push(() => strip.retire());
    steer = strip.steer;
    const hay = createStripScale(seams.scale, strip.pipeId, wide, WIDE_SCALE);
    cleanups.push(() => hay.retire());

    const connect = (role: string, pipeId: string) => {
      const handle = broker.connect(pipeId);
      cleanups.push(() => void broker.disconnect(pipeId));
      return visionPipeInput(role, handle);
    };
    const rgba = { kind: "frame", pixelFormat: "RGBA8", dtype: "U8" } as const;
    const nodes = [], edges = [];
    for (const eye of EYES) {
      const size = frameSize(cameras[eye]), scale = WIDE_SCALE / zoom[eye];
      const needle = createNeedleScale(seams.scale, cameras[eye], "drift-tiles",
        { width: Math.round(size.width * scale), height: Math.round(size.height * scale) });
      cleanups.push(() => needle.retire());
      const id = nodeId.win("calibrate-drift", "match", eye);
      workers[eye] = createVisionWorker({
        pipes: [connect("fovea", needle.pipeId), connect("wide", hay.pipeId)],
        params: { kind: "tile-match", foveaSize: size, wideScale: WIDE_SCALE } satisfies TileMatchSetup,
        meterName: id,
      }, ({ values }) => waiting[eye]?.(values as unknown as TileMatchAnswer));
      cleanups.push(() => workers[eye].terminate());
      nodes.push({ id, kind: "tile-match", owner: "win/calibrate-drift", output: { kind: "analysis", schema: "tile-match" } as const, transport: "worker" as const });
      edges.push({ from: needle.pipeId, to: id, port: "fovea", type: rgba }, { from: hay.pipeId, to: id, port: "wide", type: rgba });
    }
    cleanups.push(registerGraphWiring({ nodes, edges }));
  } catch (error) {
    close();
    throw error;
  }

  /** Each eye's answers to one request; rejects with `no_frames` when a camera or worker stays silent. */
  function match(asks: Record<Eye, MatchAsk>, options: Pick<TileMatchRequest, "tiles" | "frames" | "skip" | "still">, signal: AbortSignal) {
    const id = ++epoch;
    steer(searchRect([asks.L.look, asks.R.look], half, wide));
    return new Promise<Record<Eye, TileMatchAnswer[]>>((resolve, reject) => {
      const answers: Record<Eye, TileMatchAnswer[]> = { L: [], R: [] };
      const end = (settle: () => void) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", aborted);
        for (const eye of EYES) {
          delete waiting[eye];
          workers[eye].sendParams({ request: null });
        }
        settle();
      };
      const aborted = () => end(() => reject(connectorError(signal.reason)));
      const timer = setTimeout(() => {
        const silent = EYES.filter(eye => answers[eye].length < options.frames);
        end(() => reject(new ConnectorError("no_frames", `No match results from ${silent.join(" and ")} within ${ANSWER_TIMEOUT_MS / 1000} s.`)));
      }, ANSWER_TIMEOUT_MS);
      if (signal.aborted) return aborted();
      signal.addEventListener("abort", aborted);
      for (const eye of EYES) {
        waiting[eye] = answer => {
          if (answer.epoch !== id || answers[eye].length >= options.frames) return;
          answers[eye].push(answer);
          if (EYES.every(e => answers[e].length >= options.frames)) end(() => resolve(answers));
        };
        workers[eye].sendParams({ request: { epoch: id, ...asks[eye], ...options } satisfies TileMatchRequest });
      }
    });
  }

  const kernelMs = (eye: Eye) => workers[eye].workload()?.outputs.result?.serviceMs ?? null;

  return { match, matchMs: () => ({ L: kernelMs("L"), R: kernelMs("R") }), close };
}
