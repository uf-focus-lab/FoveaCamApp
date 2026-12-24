// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerNodeReports } from "@orchestrator/native-probes";
import { onReport } from "@orchestrator/diagnostics";
import { watchStreamFaults } from "@orchestrator/stream-faults";
import { streamFaultLines } from "@lib/orchestrator/stream-faults";
import { createSSRApp, h } from "vue";
import { renderToString } from "vue/server-renderer";
import CameraFault from "@modules/mirror-link/CameraFault.vue";
import type { NodeReport } from "@lib/orchestrator/graph-contract";

const DEVICE = "[Aravis] arv_camera_start_acquisition: [AcquisitionStart] USB3Vision write_memory error (access-denied)";
const node = (id: string, from: string, state: NodeReport["state"], error?: string): NodeReport =>
  ({ id, kind: "convert", transport: "pipe", inputs: [{ from, port: "frame", type: { kind: "frame" } as never }], output: null, state, error });

describe("stream faults", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("publishes and reports a camera whose stream refused to start, once", () => {
    let reports = [node("camera/SL/convert", "camera/SL", "running"), node("camera/SR/convert", "camera/SR", "running")];
    const unregister = registerNodeReports(() => reports);
    const seen: string[] = [], published: object[] = [], disposers: (() => void)[] = [];
    vi.spyOn(console, "error").mockImplementation(() => {});
    onReport((_, message) => seen.push(message));
    const lease = (serial: string) => ({ camera: { serial } });
    const read = watchStreamFaults("app", { L: lease("SL"), C: lease("SC"), R: lease("SR") } as never,
      { add: d => disposers.push(d) }, faults => published.push(faults));
    vi.advanceTimersByTime(2000);
    expect(published).toEqual([]);

    reports = [reports[0], node("camera/SR/convert", "camera/SR", "failed",
      `Stream<OwnedFrame>::loop crashed: Stream<Frame>::start crashed: ${DEVICE}\n0  core  0x1`),
      node("fovea", "camera/SR/convert", "failed", "chain source closed")];
    vi.advanceTimersByTime(3000);
    expect(published).toEqual([{ R: DEVICE }]);
    expect(read()).toEqual({ R: DEVICE });
    expect(seen).toEqual([`Right camera failed: ${DEVICE}`]);
    expect(streamFaultLines(read())).toEqual([{ text: "Right camera failed", title: `Right camera failed: ${DEVICE}` }]);

    disposers.forEach(d => d());
    expect(published.at(-1)).toEqual({});
    unregister();
  });

  it("covers only the failed camera's view, with the device error in the tooltip", async () => {
    const cover = (role: "L" | "R") => renderToString(createSSRApp({ render: () => h(CameraFault, { role, faults: { R: DEVICE } }) }));
    expect(await cover("L")).not.toContain("camera-fault");
    expect(await cover("R")).toContain(`title="Right camera failed: ${DEVICE}"`);
  });
});
