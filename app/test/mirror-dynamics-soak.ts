// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Nightly: three runs for the heap, and a bound on the time one turn of the loop takes.
import { describe, expect, it, vi } from "vitest";
import { liveFrameBuffers } from "@modules/calibrate-dynamics/frame-work";
import { createFrameWorkers } from "@modules/calibrate-dynamics/frame-workers";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { buildFrameWorker } from "./mirror-dynamics-frame-worker-build";
import { base, harness } from "./helpers/mirror-dynamics-harness";

describe("Mirror Dynamics over whole runs, frame workers included", () => {
  it("keeps the session's loop free through every step, the ladder included: no turn over 50 ms with the frame workers", async () => {
    const file = await buildFrameWorker();
    const h = harness({ study: "response" }, {}, views => createFrameWorkers(views, file));
    // The thread's own processor time: what the machine gives to others is no stall of the session.
    const spentMs = () => { const { user, system } = process.threadCpuUsage(); return (user + system) / 1e3; };
    let worst = 0, worstAt = "", last = spentMs();
    const probe = setInterval(() => {
      const now = spentMs(), spent = now - last;
      if (spent > worst) { worst = spent; worstAt = `${h.state.step} ${h.state.resonance.flatMap(l => l.tones).length} tones`; }
      last = now;
    }, 5);
    try {
      for (const step of ["aim", "pattern", "axes", "scan", "fit"] as const) {
        await h.until(step, "passed");
        h.command("advance");
      }
      await h.until("verify", "passed");
      expect(h.state.resonance.every(l => l.fit && !l.fit.failed)).toBe(true);
      expect(worst, worstAt).toBeLessThan(50);
      expect(h.state.threadLoad?.workersPct).toHaveLength(2);
      expect(h.state.threadLoad!.mainPct).toBeGreaterThanOrEqual(0);
    } finally {
      clearInterval(probe);
      await h.dispose();
    }
  }, 600_000);

  it("keeps no frame buffers or heap from one Frequency-response run into the next, frame workers included", async () => {
    setFlagsFromString("--expose-gc");
    const gc = runInNewContext("gc") as () => void;
    const settle = async () => {
      for (let i = 0; i < 4; i++) { gc(); await new Promise(resolve => setTimeout(resolve, 20)); }
      return { buffers: liveFrameBuffers(), heap: process.memoryUsage().heapUsed + process.memoryUsage().arrayBuffers };
    };
    // The frame workers: frames cross to them in pooled shared buffers.
    const file = await buildFrameWorker();
    const h = harness({ study: "response" }, {}, views => createFrameWorkers(views, file));
    const run = async () => {
      for (const step of ["aim", "pattern", "axes", "scan", "fit"] as const) {
        await h.until(step, "passed");
        h.command("advance");
      }
      await h.until("verify", "passed");
      await h.command("stop");
      await vi.waitFor(() => expect(h.state.phase).toBe("idle"), { timeout: 5_000 });
    };
    try {
      await run();
      const first = await settle();
      for (let i = 0; i < 2; i++) {
        h.def.commands.prepare({ ...base, study: "response" }, {} as never);
        await run();
      }
      const third = await settle();
      expect(third.buffers).toBeLessThanOrEqual(first.buffers);
      expect(third.heap - first.heap).toBeLessThan(8e6);
    } finally {
      await h.dispose();
    }
  }, 600_000);
});
