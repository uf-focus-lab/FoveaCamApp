// The imperative verbs the core tests are written in, over `Graph.apply`: every
// brick is its own owner, named by its pipe id.
import { Graph, Pipe, Tracker, Vision } from "core";
import type { Camera } from "core/Aravis";
import type { Description, Kinds, Node } from "core/Graph";
import type { PipeSpec } from "core/Pipe";
import type { KcfTracker, MultiKcfTracker } from "core/Tracker";
import type { Mat, TargetDetector } from "core/Vision";

const specs = new Map<string, PipeSpec>();
const bricks = new Map<string, Description>();

export function advertise(spec: PipeSpec): number {
  specs.set(spec.id, spec);
  return Pipe.advertise(spec);
}

type Options = { camera?: Camera; inputs?: readonly string[]; params?: object };

/** Replaces the advertised pipe by the brick's own; it stays when that fails. */
export function attachBrick(kind: keyof Kinds | "test-raw", id: string, { camera, inputs = [], params = {} }: Options = {}): true {
  const spec = specs.get(id);
  if (!spec) throw new Error(`unknown pipe ${id}`);
  const { id: _, ringDepth, ...output } = spec;
  const node = { kind, inputs, params, output, expose: { ringDepth } };
  const nodes: Record<string, object> = { [id]: node };
  if (camera) {
    const source = `camera/${camera.serial}`;
    nodes[source] = { kind: "camera", params: { device: camera } };
    node.inputs = [source];
  }
  const description = { nodes } as unknown as Description;
  if (!bricks.has(id)) Pipe.drop(id);
  try {
    Graph.apply(id, description);
  } catch (error) {
    if (!bricks.has(id)) Pipe.advertise(spec);
    throw error;
  }
  bricks.set(id, description);
  return true;
}

export function setBrickParams(id: string, params: object): boolean {
  const nodes = bricks.get(id)?.nodes;
  if (!nodes) return false;
  const next: Description = { nodes: { ...nodes, [id]: { ...nodes[id]!, params } as Node } };
  Graph.apply(id, next);
  bricks.set(id, next);
  return true;
}

export function detachBrick(id: string): boolean {
  if (!bricks.delete(id)) return false;
  Graph.apply(id, {});
  return true;
}

export function drop(id: string): void {
  if (!detachBrick(id) && Pipe.list().some((pipe) => pipe.id === id)) Pipe.drop(id);
  specs.delete(id);
}

export function close(id: string): void {
  if (Pipe.list().some((pipe) => pipe.id === id)) Pipe.close(id);
}

/** Stands in for a converter: `image` at `fps`, or what `pushFrame` hands it. */
export function createSource(id: string, image?: Mat, fps?: number, hostClock?: boolean, exposureUs?: number): true {
  const params = image ? { image, fps, hostClock, exposureUs } : {};
  Graph.apply(id, { nodes: { [id]: { kind: "test-source", params } } } as unknown as Description);
  bricks.set(id, {});
  return true;
}
export const releaseSource = detachBrick;

export const brickStats = (id: string) => Graph.report().find((row) => row.id === id && row.kind !== "pipe")?.stats;

export const allBrickStats = () =>
  Object.fromEntries(Graph.report().flatMap((row) => (row.kind === "pipe" || row.kind === "camera" ? [] : [[row.id, row.stats]])));

export function cameraConverter(camera: Camera, id: string, width: number, height: number) {
  advertise({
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
  attachBrick("convert", id, { camera });
  return () => drop(id);
}

/** Runs a node without frames of its own, its camera with it. */
function startResults(id: string, kind: string, inputs: string[], params: object = {}, camera?: Camera): void {
  const nodes: Record<string, object> = { [id]: { kind, inputs: camera ? [`camera/${camera.serial}`] : inputs, params } };
  if (camera) nodes[`camera/${camera.serial}`] = { kind: "camera", params: { device: camera } };
  const description = { nodes } as unknown as Description;
  Graph.apply(id, description);
  bricks.set(id, description);
}
export function track(source: string, kind: "kcf" | "hybrid" = "kcf", id = `${source}/${kind}`): KcfTracker {
  startResults(id, kind, [source]);
  return Tracker.tracker(id);
}
export function trackMany(camera: Camera, id: string, cal?: object): MultiKcfTracker {
  startResults(id, "multi-track", [], { cal }, camera);
  return Tracker.multiTracker(id);
}
export function detectTargets(camera: Camera, id: string, params: object): TargetDetector {
  startResults(id, "target", [], params, camera);
  return Vision.targetDetector(id);
}
/** Ends a tracker or a detector, and the iterations over it. */
export const stop = detachBrick;
