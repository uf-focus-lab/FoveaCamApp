// Copyright (c) 2026 Yuxuan Zhang. MIT license.
//
// Protocol v3 through the native transport and the real firmware simulator.
import assert from "node:assert/strict";
import { Device, Protocol, type TrajectoryFrame, type VisitEvent } from "core/Controller";
import { Sim, withTimeout } from "./support/sim.ts";

const sim = new Sim();
const device = new Device(await sim.pty());
const neutral = Protocol.Volt.decode(Protocol.Limits.NEUTRAL_BIAS);
const pose = (x: number) => ({
  left: Protocol.Volt.channels({ x, y: 0 }, neutral, 170),
  right: Protocol.Volt.channels({ x: -x, y: 0 }, neutral, 170),
});
const capture = (settleUs = 0) => device.set(Protocol.Command.Capture, {
  cameras: ["L", "R"], pulseUs: 2000, settleUs,
});
try {
  assert.deepEqual(await device.verifyVersion(), { major: 3, minor: 4, patch: 0 });
  assert.equal((await device.get(Protocol.System.State)).enabled, false);
  assert.equal((await device.get(Protocol.Config.LPF)).valueOf(), Protocol.Limits.LPF_HZ);
  assert((await device.get(Protocol.System.Timestamp)).valueOf() > 0n);
  await assert.rejects(device.set(Protocol.Command.Pose, pose(1)), { code: Protocol.RejectCode.Disabled });

  await sim.ctl("strobe L 400 1800");
  await sim.ctl("strobe R 500 1900");
  const disabled = capture();
  assert.equal((await disabled.accepted).queue_position, 0);
  assert.equal((await disabled).frame_id, 1, "camera self-test captures while disabled");

  await device.set(Protocol.System.Enable, true);
  const applied = pose(12);
  const set = device.set(Protocol.Command.Pose, applied);
  assert.equal("accepted" in set, false, "pose resolves on its sole ACK");
  const ack = await set;
  assert.deepEqual({ left: ack.left, right: ack.right }, applied);
  const committed = (await device.get(Protocol.System.Timestamp)).valueOf();
  // Send a new pose after reading the clock so t_trigger must clear the full
  // interval measured from the new pose's DAC commit.
  await device.set(Protocol.Command.Pose, pose(13));
  const request = capture(20_000);
  assert.equal((await request.accepted).queue_position, 0);
  const frame = await request;
  assert(frame.t_trigger >= committed + 20_000n);
  assert(frame.t_exposure > frame.t_trigger);
  assert.equal(frame.frame_id, 2);
  assert.deepEqual(frame.left, pose(13).left);

  const dropped = pose(14);
  device.fireAndForget(Protocol.Command.Pose, dropped);
  const silent = capture(3000);
  assert.deepEqual((await silent).right, dropped.right);

  const badPose = { ...applied, left: [0, 0, 0, 0] as typeof applied.left };
  await assert.rejects(device.set(Protocol.Command.Pose, badPose), { code: Protocol.RejectCode.Range });
  await assert.rejects(device.set(Protocol.Config.LPF, 200), { code: Protocol.RejectCode.Busy });

  await sim.ctl("strobe R off");
  const missing = capture();
  await missing.accepted;
  await assert.rejects(missing, { code: Protocol.RejectCode.Timeout });
  assert.equal(device.stats.inFlight, 0);

  // A moving pose can prevent settle, but the accepted request must
  // still terminate without causing a delayed trigger after the host stops.
  await sim.ctl("strobe R 500 1900");
  await device.set(Protocol.Command.Pose, pose(20));
  const waiting = capture(100_000);
  await waiting.accepted;
  const triggerLinesBefore = sim.lines.filter(line => /^pin (20|5) 1$/.test(line)).length;
  let next = 21;
  const moving = setInterval(() => device.fireAndForget(Protocol.Command.Pose, pose(next++ % 10 + 21)), 4);
  try {
    await assert.rejects(withTimeout(waiting, 1000, "capture settle timeout"), { code: Protocol.RejectCode.Timeout });
  } finally {
    clearInterval(moving);
  }
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(sim.lines.filter(line => /^pin (20|5) 1$/.test(line)).length, triggerLinesBefore);

  // Independent captures at the same controller timestamp can finish in
  // reverse marker order. Verify identity and per-eye edges over the PTY.
  await sim.ctl("strobe L 400 12100");
  await sim.ctl("strobe R 400 3100");
  const sendVisit = (packet: ArrayBuffer) => device.set(Protocol.Command.Visit, packet);
  const { Visit } = Protocol;
  const status = Visit.parseStatus(await sendVisit(Visit.control(9)), 9);
  const start = status.nowUs + 100_000;
  const visitDuration = 30_000;
  const packets = [
    Visit.begin(1, 1, 0, start, visitDuration, 5000, 2, 2),
    Visit.data(1, 1, 0, Uint32Array.of(0, ...status.pose, visitDuration, ...status.pose)),
    Visit.mark(1, 1, 0, 2, 5000, 12_000),
    Visit.mark(1, 1, 1, 4, 5000, 3000),
  ];
  const digest = Visit.digest(packets);
  for (const packet of packets) await sendVisit(packet);
  await sendVisit(Visit.control(13, 1, 1, digest));

  const events: VisitEvent[] = [];
  const finished = Promise.withResolvers<void>();
  device.onPush(Protocol.Command.Visit, packet => {
    if (!Visit.isEvent(packet)) return;
    const event = Visit.parseEvent(packet);
    events.push(event);
    if (event.kind === "finished") finished.resolve();
    if (event.kind === "fault") finished.reject(new Error(JSON.stringify(event)));
  });
  await sendVisit(Visit.control(14, 1, 1, digest));
  await withTimeout(finished.promise, 2000, "concurrent visit");
  assert.deepEqual(events.map(e => e.kind), ["started", "marker", "marker", "finished"]);
  const [, right, left] = events;
  assert.deepEqual([right.marker, left.marker], [1, 0]);
  assert.equal(left.triggerUs, right.triggerUs);
  assert(left.triggerEndUs - left.triggerUs >= 12_000);
  assert(right.triggerEndUs - right.triggerUs >= 3000);
  assert.notEqual(left.frameId, right.frameId);
  assert.deepEqual(Object.keys(left.edges), ["L"]);
  assert.deepEqual(Object.keys(right.edges), ["R"]);
  assert(Visit.parseStatus(await sendVisit(Visit.control(15, 1)), 15).closed);
  device.onPush(Protocol.Command.Visit, null);

  // The uploaded control points produce a 15 V midpoint on the right eye
  // from 0 V endpoints. Capture near mid-segment through the normal marker path.
  const sendTrajectory = (packet: Parameters<typeof Protocol.Command.Trajectory>[0]) =>
    device.set(Protocol.Command.Trajectory, packet);
  const cubicBegin = await sendTrajectory({
    op: "BEGIN", id: 0, sample_count: 2, period: 40_000, right_only: true, cubic: true,
  });
  assert.equal(cubicBegin.cubic, true);
  const zero = pose(0).left;
  const control = pose(20).left;
  await sendTrajectory({ op: "DATA", id: 0, first_index: 0, samples: [
    { t_offset: 0, left: zero, right: control },
    { t_offset: 40_000, left: control, right: zero },
  ] });
  await sendTrajectory({ op: "MARK", id: 0, marker: 0, t_offset: 20_000, cameras: ["R"], pulse: 2000 });
  await sendTrajectory({ op: "COMMIT", id: 0 });
  const cubicMarker = Promise.withResolvers<TrajectoryFrame>();
  device.onPush(Protocol.Command.TrajectoryFrame, frame => {
    if (frame.marker === 0) cubicMarker.resolve(frame);
  });
  await sendTrajectory({ op: "START", id: 0, cycles: 1 });
  const midpoint = await withTimeout(cubicMarker.promise, 1000, "cubic trajectory marker");
  assert.equal(midpoint.status, "OK");
  assert.deepEqual(midpoint.result.left, status.pose.slice(0, 4));
  const [positive, negative] = midpoint.result.right;
  const midpointVolts = Protocol.Volt.decode(positive - negative);
  assert(midpointVolts > 13 && midpointVolts < 16, `cubic midpoint was ${midpointVolts} V`);
  await sendTrajectory({ op: "DELETE", id: 0 });
  device.onPush(Protocol.Command.TrajectoryFrame, null);

  // Run past a lease while renewing. Then stream only silent poses and
  // verify they cannot keep the lease alive without the JS owner.
  const leaseMs = Protocol.Limits.LEASE_US / 1000;
  let statePush!: (state: { enabled: boolean; lastDisarm: number }) => void;
  const lost = new Promise<{ enabled: boolean; lastDisarm: number }>(resolve => {
    statePush = resolve;
  });
  device.onPush(Protocol.System.State, statePush);
  for (let i = 0; i < 5; i++) {
    await new Promise(resolve => setTimeout(resolve, leaseMs / 4));
    assert.equal((await device.get(Protocol.System.State)).enabled, true);
  }
  let silentPose = 10;
  const poseOnly = setInterval(() => device.fireAndForget(Protocol.Command.Pose, pose(silentPose++ % 20)), 10);
  let end;
  try {
    end = await withTimeout(lost, leaseMs + 2000, "lease disarm push");
  } finally {
    clearInterval(poseOnly);
  }
  assert.equal(end.enabled, false);
  assert.equal(end.lastDisarm, 2);
  assert.equal((await device.get(Protocol.System.State)).lastDisarm, 2);
} finally {
  device.release();
  assert.equal(await sim.quit(), 0);
}
console.log("47-firmware-sim: exact v3, pose and capture, cubic playback, typed rejects, and lease disarm OK.");
