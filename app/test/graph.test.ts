// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// The rules of docs/spec/orchestration/stream-graph.md on the in-memory graph the
// session tests run on, and the wrapper seams over it. The engine's own tests are
// test/stream-graph.cpp.

import { afterEach, describe, expect, it, vi } from "vitest";
import type { Camera } from "core/Aravis";
import { frameSpec } from "@orchestrator/pipe-spec";
import { applyGraph, graphReport, ownGraph, releaseNodes, setGraph, type Description, type Node } from "@orchestrator/graph";
import { memoryGraph } from "./helpers/memory-graph";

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
    ["an unknown field", { nodes: {}, pictures: {} }, /a description has no field `pictures`/],
    ["an unknown field of a node", { nodes: { s: { ...scale(1), input: "c" } } }, /s has no field `input`/],
    ["an unknown field of a hold", { holds: [{ pipe: "c", rate: 1 }] }, /a hold has no field `rate`/],
    ["an unknown field of an output", { nodes: { s: { ...scale(1), output: { ...output, format: "x" } } } }, /s.output has no field `format`/],
    ["an unknown field of a service", { services: { w: { kind: "w", input: [] } } }, /w has no field `input`/],
    ["an unknown kind", { nodes: { s: { kind: "scales" } } }, /unknown kind scales/],
    ["an unknown param", { nodes: { s: { ...scale(1), params: { ratio: 1, ration: 1 } } } }, /no param `ration`/],
    ["a missing param", { nodes: { u: { kind: "camera" } } }, /needs the param `device`/],
    ["too many inputs", { nodes: { s: { ...scale(1), inputs: ["c", "c"] } } }, /takes 1 inputs, not 2/],
    ["a missing output", { nodes: { s: { ...scale(1), output: undefined } } }, /needs an output/],
    ["an output of nothing", { nodes: { u: { ...camera, output } } }, /has no output/],
    ["an output without a size", { nodes: { s: { ...scale(1), output: { ...output, bytesPerFrame: 0 } } } }, /without bytesPerFrame/],
    ["a format the port cannot read", { nodes: { s: { ...scale(1), inputs: ["camera/1"] } } }, /not the camera of camera\/1/],
    ["a ring of one slot", { nodes: { s: { ...scale(1), expose: { ringDepth: 1 } } } }, /ringDepth must be from 2/],
  ])("refuses %s and changes nothing", (_, description, message) => {
    applyGraph("a", { nodes: base });
    const before = graphReport();
    expect(() => applyGraph("b", description as Description)).toThrow(message);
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

  it("names the node when params are for one it does not declare", () => {
    const graph = ownGraph({ defer: () => {} }, "app");
    graph.apply({ nodes: base });
    expect(() => graph.setParams<"scale">("s", { ratio: 0.5 })).toThrow("app declares no node s");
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

  it("tells only the worker that reads a pipe now, not the ones before it", () => {
    const first = vi.fn(), second = vi.fn();
    const deeper = (ringDepth: number) => ({ nodes: { ...base, c: { ...convert, expose: { ringDepth } } } });
    const reads = { services: { w: { kind: "worker" } }, holds: [{ pipe: "c", maxHz: Infinity, by: "w" }] };
    applyGraph("source", { nodes: base });
    const graph = ownGraph({ defer: () => {} }, "app");
    graph.apply(reads);
    graph.inputsOf("w", first);
    graph.inputsOf("w", second);
    applyGraph("source", deeper(8));
    expect([first.mock.calls.length, second.mock.calls.length]).toEqual([0, 1]);
    graph.apply({});
    applyGraph("source", deeper(6));
    graph.apply(reads);
    applyGraph("source", deeper(5));
    expect(second).toHaveBeenCalledOnce();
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
