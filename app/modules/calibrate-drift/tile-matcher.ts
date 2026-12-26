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
import { ownGraph, type Description, type Hold, type Service } from "@orchestrator/graph";
import { cropNode, scaleNode, sizeOf, tripleNodes } from "@orchestrator/graph-nodes";
import { DisposerBag } from "@orchestrator/session-resources";
import type { TileMatchSetup } from "@orchestrator/tile-match-kernel";
import { createVisionWorker, type VisionWorkerHandle } from "@orchestrator/vision-worker-host";
import type { MatchAsk } from "./self-calibrate";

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

const MATCH: Record<Eye, string> = { L: nodeId.win("calibrate-drift", "match", "L"), R: nodeId.win("calibrate-drift", "match", "R") };

type Triple = Pick<CalibratedTriple, "leases" | "undistort">;
const stripPipe = ({ leases }: Triple): string => nodeId.slice(leases.C.camera.serial, "drift-strip");

/** Undistorted wide → crop → scale and each raw fovea → scale, all to
 *  `WIDE_SCALE`, read by one tile-match worker per eye. */
function matchGraph(triple: Triple, zoom: Record<Eye, number>): Description {
  const { nodes, labels, pictures } = tripleNodes(triple, false);
  const wide = sizeOf(triple.leases.C.camera), strip = stripPipe(triple), hay = nodeId.scale(strip, "match");
  const services: Record<string, Service> = {}, holds: Hold[] = [];
  nodes[strip] = cropNode(pictures.C, wide, { rect: { x: 0, y: 0, ...wide } });
  nodes[hay] = scaleNode(strip, { width: wide.width * 2, height: wide.height * 2 }, { ratio: WIDE_SCALE });
  for (const eye of EYES) {
    const { camera } = triple.leases[eye], size = sizeOf(camera), scale = WIDE_SCALE / zoom[eye];
    const source = nodeId.convert(camera.serial), needle = nodeId.scale(source, "drift-tiles");
    nodes[needle] = scaleNode(source, size, { dsize: { width: Math.round(size.width * scale), height: Math.round(size.height * scale) } });
    services[MATCH[eye]] = { kind: "tile-match", transport: "worker", output: { kind: "analysis", schema: "tile-match" } };
    holds.push({ pipe: needle, maxHz: Infinity, by: MATCH[eye], port: "fovea" }, { pipe: hay, maxHz: Infinity, by: MATCH[eye], port: "wide" });
  }
  return { nodes, labels, services, holds };
}

export function createTileMatcher(triple: Triple, zoom: Record<Eye, number>) {
  if (!triple.undistort) throw new ConnectorError("not_ready", "The wide camera has no intrinsic calibration.");
  const wide = sizeOf(triple.leases.C.camera), foveas = { L: sizeOf(triple.leases.L.camera), R: sizeOf(triple.leases.R.camera) };
  // Disposed in reverse: the workers before the rings they read.
  const cleanups: (() => void)[] = [];
  const graph = ownGraph({ defer: (cleanup) => void cleanups.push(cleanup as () => void) }, "calibrate-drift/match");
  const close = () => {
    const bag = new DisposerBag();
    bag.push(...cleanups.splice(0).reverse());
    bag.dispose();
  };

  let epoch = 0;
  const waiting: Partial<Record<Eye, (answer: TileMatchAnswer) => void>> = {};
  const workers = {} as Record<Eye, VisionWorkerHandle>;
  const half = {
    width: Math.max(...EYES.map(eye => foveas[eye].width / zoom[eye])) / 2,
    height: Math.max(...EYES.map(eye => foveas[eye].height / zoom[eye])) / 2,
  };

  try {
    graph.apply(matchGraph(triple, zoom));
    for (const eye of EYES) {
      const worker = workers[eye] = createVisionWorker({
        pipes: graph.inputsOf(MATCH[eye], (input) => worker.setInput(input)),
        params: { kind: "tile-match", foveaSize: foveas[eye], wideScale: WIDE_SCALE } satisfies TileMatchSetup,
        meterName: MATCH[eye],
      }, ({ values }) => waiting[eye]?.(values as unknown as TileMatchAnswer));
      cleanups.push(() => worker.terminate());
    }
  } catch (error) {
    close();
    throw error;
  }

  /** Each eye's answers to one request; rejects with `no_frames` when a camera or worker stays silent. */
  function match(asks: Record<Eye, MatchAsk>, options: Pick<TileMatchRequest, "tiles" | "frames" | "skip" | "still">, signal: AbortSignal) {
    const id = ++epoch;
    graph.setParams<"fovea">(stripPipe(triple), { rect: searchRect([asks.L.look, asks.R.look], half, wide) });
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
