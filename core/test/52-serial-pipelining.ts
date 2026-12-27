// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Serial pipelining, host side: the Device driving the firmware simulator
// (test/build/fovea-fw-sim). The sim is frozen with SIGSTOP so "in flight" is
// deterministic. Proves:
//   1. N requests issued back to back are all in flight at once, resolve in
//      issue order, and cost about one round trip rather than N.
//   2. A burst larger than the kernel tty queue queues in the Device's
//      transmit tail and drains on its own once the device reads again.
// The tail-overflow rejection is covered by 57-serial-lifecycle.
//
// Spec: docs/spec/controller/serial-protocol.md#pipelining.
// Run UNSANDBOXED: node core/test/52-serial-pipelining.ts

import assert from "node:assert/strict";
import { once } from "node:events";
import { Device } from "core/Controller";
import { Sim, sleep, withTimeout } from "./support/sim.ts";

// Host bytes are taken once per millisecond, like a USB polling interval, so
// the sequential baseline is bound by round trips rather than throughput.
const sim = new Sim(["--loop-us", "50", "--rx-interval-us", "1000"]);
let device: InstanceType<typeof Device> | null = null;
let frozen = false;

try {
  const ptyLine = await sim.waitLine((l) => l.startsWith("pty "), 0, 5000, "pty path");
  device = new Device(ptyLine.line.slice(4));
  const dev = device;
  await withTimeout(dev.verifyVersion(), 5000, "verifyVersion");
  const mcuNow = async () => (await dev.state()).now;

  // --- 1: N requests in flight at once, ~one RTT ------------------------------
  {
    const N = 128;
    const issue = (order: number[]) =>
      Array.from({ length: N }, (_, i) =>
        dev.state().then((s) => {
          order.push(i);
          return s.now;
        }),
      );

    sim.freeze();
    frozen = true;
    const frozenOrder: number[] = [];
    const frozenReqs = issue(frozenOrder);
    await sleep(20);
    assert.equal(dev.stats.inFlight, N, `all ${N} requests in flight at once`);
    assert.equal(frozenOrder.length, 0, "nothing resolved while the device is frozen");
    sim.thaw();
    frozen = false;
    const stamps = await withTimeout(Promise.all(frozenReqs), 5000, "frozen-burst reads");
    assert.deepEqual(frozenOrder, [...Array(N).keys()], "resolved in issue order");
    for (let i = 1; i < N; i++) assert(stamps[i] >= stamps[i - 1], "MCU handled them in send order");
    assert.equal(dev.stats.inFlight, 0, "pending map drained");

    const s0 = performance.now();
    for (let i = 0; i < N; i++) await withTimeout(mcuNow(), 5000, `sequential read ${i}`);
    const seqMs = performance.now() - s0;
    const liveOrder: number[] = [];
    const p0 = performance.now();
    await withTimeout(Promise.all(issue(liveOrder)), 5000, "pipelined reads");
    const pipeMs = performance.now() - p0;
    assert.deepEqual(liveOrder, [...Array(N).keys()], "live burst resolved in issue order");
    assert(
      pipeMs * 2 < seqMs,
      `N pipelined reads cost ~one RTT, not N (pipelined ${pipeMs.toFixed(2)} ms vs ` +
        `sequential ${seqMs.toFixed(2)} ms)`,
    );
    console.log(
      `52-serial-pipelining: §1 ${N} reads in flight at once; pipelined ${pipeMs.toFixed(2)} ms ` +
        `vs sequential ${seqMs.toFixed(2)} ms OK.`,
    );
  }

  // --- 2: a burst past the kernel queue queues, then drains on its own --------
  {
    sim.freeze();
    frozen = true;
    const reqs: Promise<unknown>[] = [];
    const order: number[] = [];
    let queuedPeak = 0;
    for (let i = 0; i < 20000 && queuedPeak === 0; i++) {
      reqs.push(dev.state().then(() => order.push(i)));
      if (i % 64 === 63) queuedPeak = dev.stats.txQueuedBytes;
    }
    assert(queuedPeak > 0, `burst overflowed the kernel tty queue into the TX tail (${queuedPeak} B)`);
    const n = reqs.length;
    assert.equal(dev.stats.inFlight, n, `${n} requests in flight, none thrown`);
    sim.thaw();
    frozen = false;
    const settled = await withTimeout(Promise.allSettled(reqs), 30000, "queued burst");
    // A host that reads too slowly loses replies: the controller drops and counts them.
    const lost = settled.filter((r) => r.status === "rejected").length;
    assert.equal(lost, (await dev.state()).txDropped, "only replies the controller dropped are lost");
    assert.equal(order.length, n - lost, "every other request resolves");
    assert(order.every((at, i) => i === 0 || at > order[i - 1]), "queued requests resolve in order");
    assert.equal(dev.stats.txQueuedBytes, 0, "TX tail drained");
    assert.equal(dev.stats.inFlight, 0, "pending map drained");
    console.log(`52-serial-pipelining: §2 ${n}-request burst queued (peak tail ${queuedPeak} B) and drained, ${lost} replies dropped OK.`);
  }

  dev.close();
  device = null;
  const exited = once(sim.proc, "exit");
  await sim.ctl("quit");
  const [code] = (await withTimeout(exited, 5000, "sim exit")) as [number | null];
  assert.equal(code, 0, "sim exits 0 on quit");
  console.log("52-serial-pipelining: ALL OK");
  process.exit(0);
} finally {
  if (frozen) sim.proc.kill("SIGCONT");
  device?.close();
  if (sim.proc.exitCode === null) sim.proc.kill("SIGKILL");
}
