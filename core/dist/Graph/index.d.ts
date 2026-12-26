// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
/// <reference path="./kinds.d.ts" />
import type { Point2d, Rect } from "core/Geometry";
import type { PipeSpec, ProbeSnapshot } from "core/Pipe";

declare module "core/Graph" {
  /** Path to the resolved native module injected by JS loader */
  export const __origin__: string;

  /** The node kinds, generated from their C++ declarations (`kinds.d.ts`). */
  export interface Kinds {}

  /** What a node publishes; a frame's own size may be smaller, up to the max. */
  export type Output = Omit<PipeSpec, "id" | "ringDepth">;

  /** The ring that lets another process or a JS worker read a node. */
  export interface Expose {
    ringDepth?: number;
  }

  export type Node = {
    [K in keyof Kinds]: { kind: K } & (Kinds[K]["inputs"] extends readonly []
      ? { inputs?: readonly [] }
      : { inputs: Kinds[K]["inputs"] }) &
      ({} extends Kinds[K]["params"]
        ? { params?: Kinds[K]["params"] }
        : { params: Kinds[K]["params"] }) &
      (Kinds[K]["output"] extends true ? { output: Output; expose?: Expose } : {});
  }[keyof Kinds];

  /** Keeps `pipe` producing for a reader outside the graph. `maxHz` is the rate
   *  its ring is written at, 0 (the default) for a reader that taps the frames
   *  in process. `by` names the service that reads, on its input `port`. */
  export interface Hold {
    pipe: string;
    maxHz?: number;
    by?: string;
    port?: string;
  }

  export type StreamType =
    | { kind: "frame"; pixelFormat: string; dtype: string }
    | { kind: "track" }
    | { kind: "detect" }
    | { kind: "analysis"; schema: string };

  export interface Input {
    from: string;
    port: string;
    type: StreamType;
    lossy?: boolean;
  }

  /** Something that runs outside the graph and is drawn with it. A service two
   *  owners declare is one node with the inputs of both; one without a `kind`
   *  only adds inputs. */
  export interface Service {
    kind?: string;
    /** `js` and `worker` run JavaScript: no sample on its way to a mirror or a
     *  recording may pass them. */
    transport?: "native" | "js" | "worker" | "sink";
    inputs?: readonly Input[];
    output?: StreamType | null;
  }

  /** One owner's part of the graph. */
  export interface Description {
    nodes?: Readonly<Record<string, Node>>;
    holds?: readonly Hold[];
    services?: Readonly<Record<string, Service>>;
    /** Display names of nodes, by id. */
    labels?: Readonly<Record<string, string>>;
  }

  export interface Applied {
    epoch: number;
    /** The ring, for an exposed node. */
    shmName?: string;
  }

  export interface Row {
    id: string;
    kind: string;
    transport: "pipe" | "native" | "js" | "worker" | "sink";
    owners: string[];
    label?: string;
    /** How each input arrives: a pointer in this process, a shared-memory ring,
     *  or through JavaScript. */
    inputs: (Input & { transport: "native" | "ring" | "js"; queue?: { highWater: number; capacity: number } })[];
    output: StreamType | null;
    epoch?: number;
    state?: "parked" | "running" | "starved" | "failed";
    error?: string;
    stats?: ProbeSnapshot;
    pipe?: { consumers: number; bytesTotal: number; readers: { by: string; maxHz: number }[] };
  }

  /** Makes the part of the graph `owner` declared equal `description`, or throws
   *  and changes nothing; `{}` is teardown. A node with the same kind, inputs
   *  and output takes new params while it runs where its kind can; anything else
   *  replaces the node and what depends on it, and moves every reader along or
   *  throws. Returns the owner's nodes, the pipes it holds, and every node that
   *  was replaced. */
  export function apply(owner: string, description: Description): Record<string, Applied>;

  /** The rules of `apply` on a graph that only the arguments describe: throws as it
   *  would, else says every node afterwards, producers first, and those built anew.
   *  Builds nothing, so anything may stand in for a camera. */
  export function check(
    owner: string,
    description: Description,
    running: { owners: Readonly<Record<string, Description>>; nodes: Readonly<Record<string, Node>> },
  ): { order: string[]; replaced: string[] };

  /** New params for one node, in full, without planning the graph: for a caller
   *  that steers at frame rate. False where only `apply` can make the change:
   *  the kind takes none while it runs, or another owner declares the node. */
  export function patch(owner: string, id: string, params: object): boolean;

  /** What a `servo` did with one tracked result. */
  export interface ServoResult {
    /** The run it belongs to: the node's `run` when it came. */
    run: number;
    found: boolean;
    center?: Point2d;
    bbox?: Rect;
    /** Ten misses in a row ended the run. */
    lost: boolean;
    /** It may turn the eye. */
    steering: boolean;
    stepped: boolean;
    /** From the end of the frame's exposure. */
    latencyMs: number;
    /** The center's distance from the goal, and the turn that takes. */
    errorPx?: Point2d;
    correctionRad?: Point2d;
    /** The eye's own angle asked for last. */
    aim: Point2d;
    used: number;
    /** Why the last aim was refused; the servo starts again from the mirror. */
    refused?: string;
    /** Results without a mirror pose of their exposure. */
    skipped: number;
  }
  /** An aim the stream answered, or the first of a row too old to act on. */
  export interface MirrorOutResult {
    /** From the sample's own time to the answer. */
    ageMs?: number;
    refused?: string;
    stale: boolean;
    /** Aims dropped as stale so far. */
    dropped: number;
  }

  /** Runs `read` with the newest result of a node until released: for a display,
   *  telemetry or a solver, never on the way to a mirror. A busy loop misses
   *  results; the node never waits. */
  export function tap<T = unknown>(id: string, read: (result: T) => void): () => void;

  /** The running graph with its meters. For a slow poll, not per frame. */
  export function report(): Row[];

  export function kinds(): Record<
    string,
    {
      ports: string[];
      /** What each port reads; empty where the kind checks for itself. */
      accepts: string[][];
      emits?: string;
      follows: boolean;
      params: { name: string; type: string; optional: boolean }[];
      live: boolean;
      output: boolean;
      test: boolean;
    }
  >;
}
