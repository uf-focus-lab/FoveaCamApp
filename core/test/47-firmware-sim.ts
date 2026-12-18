// Copyright (c) 2026 Yuxuan Zhang. MIT license.
//
// Protocol 4.0.0 through the native transport and the real firmware simulator:
// handshake, state, power, typed refusals, and the lease kept by the idle host
// and lost by a stalled one.
import assert from "node:assert/strict";
import { type ControllerState, Device, Protocol } from "core/Controller";
import { Sim, sleep, waitUntil } from "./support/sim.ts";

const sim = new Sim();
const device = new Device(await sim.pty());
try {
  assert.deepEqual(await device.verifyVersion(), { ...Protocol.Version });
  const initial = await device.state();
  assert.equal(initial.enabled, false);
  assert.equal(initial.bias, Protocol.Limits.NEUTRAL_BIAS);
  assert(initial.now > 0n);

  const biasInterval = () => sleep(Protocol.Limits.BIAS_INTERVAL_US / 1000);
  assert.equal(await device.setBias(Protocol.Limits.NEUTRAL_BIAS), Protocol.Limits.NEUTRAL_BIAS);
  await biasInterval();
  await assert.rejects(device.setBias(0), { code: Protocol.Status.Range });
  await biasInterval();

  const enabled = await device.enable();
  assert.deepEqual(enabled, { enabled: true, profile: "baseline", grant: "notRequested" });
  assert.equal((await device.state()).enabled, true);
  await biasInterval();
  await assert.rejects(device.setBias(Protocol.Limits.NEUTRAL_BIAS), { code: Protocol.Status.Busy });

  const states: ControllerState[] = [];
  device.onState((state) => states.push(state));
  await sleep((2 * Protocol.Limits.LEASE_US) / 1000);
  assert.equal((await device.state()).enabled, true, "the idle host keeps the lease");
  assert(device.stats.keepAlives > 0);

  const stall = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(stall, 0, 0, Protocol.Limits.LEASE_US / 1000 + 2000);
  await waitUntil(() => states.length > 0, 2000, "lease disarm push");
  assert.equal(states[0].enabled, false);
  assert.equal(states[0].disarm, "lease");
  assert.equal((await device.state()).disarm, "lease");

  const list = await device.store("list", Uint8Array.of(0));
  assert(list.op === "list");
  assert.deepEqual([list.revision, list.total, list.entries], [0, 0, []]);
  const bound = await device.bind({ serials: [101, 102, 103] });
  assert.deepEqual(bound.results, ["absent", "absent", "absent"]);
  await assert.rejects(device.bind({ serials: [101, 102, 103] }), { code: Protocol.Status.Throttled });
  await sleep(Protocol.Limits.ENABLE_INTERVAL_US / 1000);
  assert.deepEqual(await device.enable({ profile: "lifted" }), {
    enabled: true,
    profile: "baseline",
    grant: "bindMismatch",
  });
  await device.disable();
  await assert.rejects(device.enable(), { code: Protocol.Status.Throttled });
} finally {
  device.close();
  assert.equal(await sim.quit(), 0);
}
console.log("47-firmware-sim: exact 4.0.0, state, power, refusals, lease, STORE, BIND and throttles OK.");
