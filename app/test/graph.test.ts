// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// The rules of docs/spec/orchestration/stream-graph.md on the in-memory graph the
// session tests run on, and the wrapper seams over it. The engine's own tests are
// test/stream-graph.cpp.

import { afterEach, describe, expect, it, vi } from "vitest";
import type { Camera } from "core/Aravis";
import { frameSpec } from "@orchestrator/brick";
import { applyGraph, graphReport, memoryGraph, ownGraph, releaseNodes, setGraph, type Node } from "@orchestrator/graph";
import { graphSeams } from "@orchestrator/graph-seams";
import { createScalePipe } from "@orchestrator/scale-pipe";
import { createStereoPipe } from "@orchestrator/stereo-pipe";

const output = { pixelFormat: "RGBA8", dtype: "U8", width: 4, height: 4, channels: 4, stride: 16, bytesPerFrame: 64 };
const camera = { kind: "camera", params: { device: { serial: "1" } as Camera } } as const;
const convert = { kind: "convert", inputs: ["camera/1"], output, expose: {} } as const;
const scale = (ratio: number, input = "c") => ({ kind: "scale", inputs: [input], params: { ratio }, output }) satisfies Node;
const base = { "camera/1": camera, c: convert };
const ids = () => graphReport().map((row) => row.id).sort();
const epochs = () => Object.fromEntries(graphReport().map((row) => [row.id, row.epoch]));

afterEach(() => {
  setGraph(memoryGraph());
});

describe("the declared graph", () => {
  it("patches params in place and replaces a node of another shape with its readers", () => {
    applyGraph("a", { nodes: { ...base, s: scale(1), t: scale(1, "s") } });
    const before = epochs();
    applyGraph("a", { nodes: { ...base, s: scale(0.5), t: scale(1, "s") } });
    expect(epochs()).toEqual(before);
    applyGraph("a", { nodes: { ...base, s: { ...scale(0.5), expose: {} }, t: scale(1, "s") } });
    expect(epochs()).toMatchObject({ "camera/1": before["camera/1"], c: before.c });
    expect(epochs().s).not.toBe(before.s);
    expect(epochs().t).not.toBe(before.t);
  });

  it("keeps a node while an owner names it or something reads it", () => {
    applyGraph("a", { nodes: base });
    applyGraph("b", { nodes: { ...base, s: scale(1) } });
    applyGraph("a", {});
    expect(ids()).toEqual(["c", "camera/1", "s"]);
    applyGraph("r", { holds: [{ pipe: "s" }] });
    applyGraph("b", {});
    expect(ids()).toEqual(["c", "camera/1", "s"]);
    applyGraph("r", {});
    expect(ids()).toEqual([]);
  });

  it.each([
    ["an unknown input", { nodes: { s: scale(1, "nothing") } }, /nothing is read but is no node/],
    ["a cycle", { nodes: { s: scale(1, "t"), t: scale(1, "s") } }, /cycle/],
    ["another owner's spec", { nodes: { "camera/1": camera, c: { ...convert, expose: undefined } } }, /declared differently/],
    ["a ring rate without a ring", { nodes: { s: scale(1) }, holds: [{ pipe: "s", maxHz: 60 }] }, /without `expose`/],
  ])("refuses %s and changes nothing", (_, description, message) => {
    applyGraph("a", { nodes: base });
    const before = graphReport();
    expect(() => applyGraph("b", description)).toThrow(message);
    expect(graphReport()).toEqual(before);
  });

  it("draws a hold as its service's input, and labels", () => {
    applyGraph("a", { nodes: base, labels: { "camera/1": "L" } });
    applyGraph("r", { services: { r: { kind: "recorder", transport: "sink" } }, holds: [{ pipe: "c", by: "r", port: "left" }] });
    expect(graphReport()).toMatchObject([{ id: "camera/1", label: "L" }, { id: "c", state: "running" }, { id: "r", kind: "recorder", inputs: [{ from: "c", port: "left" }] }]);
  });

  it("ends with its activation, and refuses to come back", () => {
    const disposers: (() => void)[] = [];
    const graph = ownGraph({ defer: (d) => void disposers.push(d as () => void) }, "app");
    graph.apply({ nodes: { ...base, s: scale(1) } });
    graph.setParams<"scale">("s", { ratio: 0.25 });
    disposers.forEach((dispose) => dispose());
    expect(ids()).toEqual([]);
    expect(() => graph.apply({ nodes: base })).toThrow(/has gone/);
  });

  it("patches what one owner declares and applies what two share", () => {
    const memory = memoryGraph(), apply = vi.fn(memory.apply), onChange = vi.fn();
    setGraph({ ...memory, apply }, onChange);
    const graph = ownGraph({ defer: () => {} }, "app");
    graph.apply({ nodes: { ...base, s: scale(1) } });
    graph.setParams<"scale">("s", { ratio: 0.5 });
    expect(apply).toHaveBeenCalledOnce();
    expect(onChange).toHaveBeenCalledOnce();
    applyGraph("b", { nodes: { ...base, s: scale(0.5) } });
    expect(() => graph.setParams<"scale">("s", { ratio: 0.25 })).toThrow(/declared differently/);
    applyGraph("b", {});
    graph.setParams<"scale">("s", { ratio: 0.25 });
    expect(() => applyGraph("b", { nodes: { ...base, s: scale(0.25) } })).not.toThrow();
  });

  it("tells a worker the ring of a node any owner replaced, until the worker's graph ends", () => {
    const disposers: (() => void)[] = [], moved = vi.fn();
    applyGraph("source", { nodes: base });
    const graph = ownGraph({ defer: (d) => void disposers.push(d as () => void) }, "app");
    graph.apply({ services: { w: { kind: "worker" } }, holds: [{ pipe: "c", maxHz: Infinity, by: "w", port: "wide" }] });
    const [input] = graph.inputsOf("w", moved);
    expect(input).toMatchObject({ role: "wide", width: 4, bytesPerFrame: 64 });
    applyGraph("source", { nodes: { ...base, c: { ...convert, expose: { ringDepth: 8 } } } });
    expect(moved).toHaveBeenCalledOnce();
    expect(moved.mock.calls[0]![0]).toMatchObject({ role: "wide" });
    expect(moved.mock.calls[0]![0].shmName).not.toBe(input!.shmName);
    disposers.forEach((dispose) => dispose());
    applyGraph("source", { nodes: base });
    expect(moved).toHaveBeenCalledOnce();
  });

  it("keeps a tracker running when its source is replaced", () => {
    const kcf = { kind: "kcf", inputs: ["c"] } as const;
    applyGraph("a", { nodes: { ...base, k: kcf } });
    const before = epochs();
    const applied = applyGraph("a", { nodes: { ...base, c: { ...convert, expose: { ringDepth: 8 } }, k: kcf } });
    expect(epochs().k).toBe(before.k);
    expect(applied.c!.epoch).not.toBe(before.c);
  });

  it("releases the nodes a dead owner left, and keeps what is only drawn", () => {
    applyGraph("controller", { services: { controller: { kind: "controller" } } });
    applyGraph("app", { nodes: base, holds: [{ pipe: "c" }] });
    releaseNodes();
    expect(ids()).toEqual(["controller"]);
  });
});

describe("the wrappers' seams", () => {
  it("declare one node per brick, keep an omitted stereo param and retire it", () => {
    const onChange = vi.fn(), memory = memoryGraph();
    const apply = vi.fn(memory.apply);
    setGraph({ ...memory, apply }, onChange);
    const seams = graphSeams();
    const spec = frameSpec("camera/1/convert", 4, 4);
    seams.registry.advertise(spec);
    seams.registry.attach({ serial: "1" } as Camera, spec.id);
    const small = createScalePipe(seams.scale, "camera/1/convert", "small", { maxWidth: 4, maxHeight: 4, params: { ratio: 0.5 } });
    small.retune({ dwidth: 2 });
    const stereo = createStereoPipe(seams.stereo, spec.id, spec.id, "stereo/x", { maxWidth: 4, maxHeight: 4, params: { minDisparity: -8, numDisparities: 16 } });
    stereo.retune({ wls: true });
    const params = (id: string) => (apply.mock.calls.findLast(([owner]) => owner === id)![1].nodes![id] as { params: object }).params;
    expect(params(small.pipeId)).toEqual({ dwidth: 2 });
    expect(params(stereo.pipeId)).toEqual({ minDisparity: -8, numDisparities: 16, wls: true });
    expect(graphReport().map((row) => [row.id, row.owners])).toContainEqual(["camera/1", ["camera/1/convert"]]);
    stereo.retire();
    small.retire();
    seams.registry.detach(spec.id);
    expect(ids()).toEqual([]);
    expect(onChange).toHaveBeenCalledTimes(apply.mock.calls.length);
  });
});
