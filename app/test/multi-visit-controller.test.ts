// Copyright (c) 2026 Yuxuan Zhang. MIT license.
import { afterEach, expect, it, vi } from "vitest";
import { MissedVisitDeadline, VisitController, type VisitTransport } from "@orchestrator/visit-controller";
import { demoRig, demoTargets, SimulationClock } from "@modules/multi-fovea/planner/simulation";

function turn() {
  const t = new SimulationClock(demoRig(), demoTargets()).next();
  if (t?.kind !== "planned") throw new Error("Missing planned visit");
  return t;
}

function lostAck(loseStatus: boolean) {
  let queued = 0;
  const operations: number[] = [];
  const link: VisitTransport = {
    bias: 90, dv: 170, subscribe: () => () => {},
    async send(packet) {
      const op = new Uint8Array(packet)[0];
      operations.push(op);
      if (op === 14) queued++;
      if (op === 14 || op === 9 && queued && loseStatus) return new Promise(() => {});
      if (op >= 10 && op <= 12) return packet.slice(0, 9);
      const reply = new DataView(new ArrayBuffer(56));
      reply.setUint8(0, op);
      reply.setUint8(1, Number(op === 15));
      reply.setUint32(4, 1, true);
      reply.setUint32(16, 1, true);
      reply.setUint32(24, queued, true);
      return reply.buffer;
    },
  };
  return { operations, controller: new VisitController(link, 1, () => {}) };
}

afterEach(() => vi.useRealTimers());

it("sends SEAL behind the final MARK without waiting for its acknowledgement", async () => {
  const mark = Promise.withResolvers<ArrayBuffer>();
  const seal = Promise.withResolvers<void>();
  const planned = turn();
  const samples = planned.motion.samples;
  let markAck: ArrayBuffer | undefined;
  const controller = new VisitController({
    bias: 90, dv: 170, subscribe: () => () => {},
    async send(packet) {
      const op = new Uint8Array(packet)[0];
      if (op === 12) {
        markAck = packet.slice(0, 9);
        return mark.promise;
      }
      if (op >= 10 && op <= 11) return packet.slice(0, 9);
      const reply = new DataView(new ArrayBuffer(56));
      reply.setUint8(0, op);
      reply.setUint32(4, 1, true);
      reply.setUint32(16, 1, true);
      if (op === 13) seal.resolve();
      return reply.buffer;
    },
  }, 1, () => {});
  const next = { ...planned, motion: { ...planned.motion, samples: [samples[0], samples.at(-1)!] } };
  const staged = controller.stage(next, 0, 10_000, 100);
  await expect(Promise.race([seal.promise, staged])).resolves.toBeUndefined();
  mark.resolve(markAck!);
  await expect(staged).resolves.toMatchObject({ staged: 1 });
});

it("uploads equal-offset independent pulses and rejects a collision before BEGIN", async () => {
  const planned = turn();
  const marker = planned.schedule.markers[0];
  const pulse = Math.floor(marker.pulseUs / 2);
  const first = { ...marker, cameras: ["L" as const] };
  const right = { ...marker, cameras: ["R" as const], pulseUs: pulse };
  const { controller, operations } = lostAck(false);
  const program = { ...planned, schedule: { ...planned.schedule, markers: [first, right] } };
  await expect(controller.stage({
    ...program, schedule: { ...program.schedule, markers: [first, { ...right, cameras: ["L"] }] },
  }, 0, 10_000, 100)).rejects.toThrow("overlapping visit markers on the same camera");
  expect(operations).toEqual([9]);
  await expect(controller.stage(program, 0, 10_000, 100)).resolves.toMatchObject({ staged: 1 });
  expect(operations.filter(op => op === 12)).toHaveLength(2);
});

it("reconciles an accepted visit after a lost acknowledgement without issuing a duplicate", async () => {
  vi.useFakeTimers();
  const { controller, operations } = lostAck(false);
  await controller.stage(turn(), 0, 10_000, 100);
  const pending = controller.queue(1);
  await vi.advanceTimersByTimeAsync(100);
  expect((await pending).accepted).toBe(1);
  expect(operations.slice(-3)).toEqual([13, 14, 9]);
  await expect(controller.queue(1)).rejects.toThrow("not sealed");
});

it("leaves the predecessor running after STATUS confirms that a timed-out QUEUE expired unaccepted", async () => {
  vi.useFakeTimers();
  const operations: number[] = [];
  const controller = new VisitController({
    bias: 90, dv: 170, subscribe: () => () => {},
    async send(packet) {
      const op = new Uint8Array(packet)[0];
      operations.push(op);
      if (op >= 10 && op <= 12) return packet.slice(0, 9);
      if (op === 14) return new Promise(() => {});
      const reply = new DataView(new ArrayBuffer(56));
      reply.setUint8(0, op);
      reply.setUint32(4, 1, true);
      reply.setUint32(8, 1, true);
      reply.setUint32(16, op === 16 ? 0 : 2, true);
      reply.setUint32(24, 1, true);
      if (operations.includes(14)) reply.setBigUint64(32, 10_001n, true);
      return reply.buffer;
    },
  }, 1, () => {});
  await controller.stage({ ...turn(), visit: 2 }, 1, 10_000, 100);
  const pending = expect(controller.queue(2)).rejects.toBeInstanceOf(MissedVisitDeadline);
  await vi.advanceTimersByTimeAsync(100);
  await pending;
  await expect(controller.discard(2)).resolves.toMatchObject({ active: 1, accepted: 1, staged: 0 });
  expect(operations.slice(-4)).toEqual([13, 14, 9, 16]);
});

it("stops and fences further staging when acceptance cannot be reconciled", async () => {
  vi.useFakeTimers();
  const { controller, operations } = lostAck(true);
  await controller.stage(turn(), 0, 10_000, 100);
  const pending = expect(controller.queue(1)).rejects.toThrow("Unknown visit reservation");
  await vi.advanceTimersByTimeAsync(300);
  await pending;
  await controller.stop(); // Rolling cleanup shares the emergency stop.
  expect(operations.slice(-4)).toEqual([14, 9, 9, 15]);
  await expect(controller.stage(turn(), 0, 20_000, 100)).rejects.toThrow("stopped");
});

it("reports STATUS after two lost acknowledgements", async () => {
  vi.useFakeTimers();
  const send = vi.fn<VisitTransport["send"]>(() => new Promise(() => {}));
  const controller = new VisitController({ bias: 90, dv: 170, subscribe: () => () => {}, send }, 1, () => {});
  const pending = expect(controller.status()).rejects.toThrow("Visit acknowledgement timeout (STATUS)");
  await vi.advanceTimersByTimeAsync(200);
  await pending;
  expect(send).toHaveBeenCalledTimes(2);
});

it.each([
  { name: "closed", run: 1, flags: [1] },
  { name: "stopping", run: 1, flags: [2] },
  { name: "closed after retry", run: 1, flags: [0, 1] },
  { name: "still open after retry", run: 1, flags: [0, 0] },
  { name: "another run", run: 2, flags: [0] },
])("reconciles a lost STOP when STATUS reports $name", async ({ run, flags }) => {
  vi.useFakeTimers();
  const ops: number[] = [];
  let poll = 0;
  const link: VisitTransport = {
    bias: 90, dv: 170, subscribe: () => () => {},
    async send(packet) {
      const request = new DataView(packet), op = request.getUint8(0);
      ops.push(op);
      if (op === 15) {
        expect(request.getUint32(1, true)).toBe(1);
        return new Promise(() => {});
      }
      const reply = new DataView(new ArrayBuffer(56));
      reply.setUint8(0, op);
      reply.setUint8(1, flags[poll++]);
      reply.setUint32(4, run, true);
      return reply.buffer;
    },
  };
  const controller = new VisitController(link, 1, () => {});
  const pending = flags.at(-1)
    ? expect(controller.stop()).resolves.toMatchObject({ run: 1, closed: flags.at(-1) === 1 })
    : expect(controller.stop()).rejects.toThrow("Visit acknowledgement timeout (STOP)");
  await vi.advanceTimersByTimeAsync(200);
  await pending;
  expect(ops).toEqual(flags.flatMap(() => [15, 9]));
});

it.each([false, true])("reconciles a lost BEGIN only for the unqueued visit (already queued = %s)", async queued => {
  vi.useFakeTimers();
  const ops: number[] = [];
  const controller = new VisitController({
    bias: 90, dv: 170, subscribe: () => () => {},
    async send(packet) {
      const op = new Uint8Array(packet)[0];
      ops.push(op);
      if (op === 10) return new Promise<ArrayBuffer>(() => {});
      const state = new DataView(new ArrayBuffer(56));
      state.setUint8(0, op);
      state.setUint32(4, 1, true);
      state.setUint32(8, 1, true);
      state.setUint32(24, 1, true);
      if (op === 9 && ops.length > 1) state.setUint32(queued ? 12 : 16, 2, true);
      return state.buffer;
    },
  }, 1, () => {});
  const outcome = controller.stage({ ...turn(), visit: 2 }, 1, 10_000, 100).catch(e => e);
  await vi.advanceTimersByTimeAsync(100);
  const error = await outcome;
  expect(error.message).toBe("Visit acknowledgement timeout (BEGIN)");
  expect(error.status?.active).toBe(queued ? undefined : 1);
  expect(ops).toEqual(queued ? [9, 10, 9] : [9, 10, 9, 16]);
});

it("references identical sealed paths with fresh triggers and reuploads changed samples", async () => {
  const packets: DataView[] = [];
  const controller = new VisitController({
    bias: 90, dv: 170, subscribe: () => () => {},
    async send(packet) {
      const p = new DataView(packet);
      packets.push(p);
      const op = p.getUint8(0);
      if ([10, 11, 12, 17].includes(op)) return packet.slice(0, 9);
      const reply = new DataView(new ArrayBuffer(56));
      reply.setUint8(0, op);
      reply.setUint32(4, 1, true);
      if (op === 13) reply.setUint32(16, p.getUint32(5, true), true);
      return reply.buffer;
    },
  }, 1, () => {});
  const plan = structuredClone(turn());
  await controller.stage(plan, 0, 10_000, 100);
  const digest = packets.at(-1)!.getUint32(9, true);
  packets.length = 0;
  await controller.stage({ ...plan, visit: 2 }, 1, 60_000, 100);
  expect(packets.map(p => p.getUint8(0))).toEqual([10, 17, 12, 13]);
  expect(packets[1].getUint32(9, true)).toBe(1);
  expect(packets[1].getUint32(13, true)).toBe(digest);
  packets.length = 0;
  plan.motion.samples[1].right.x += 0.1;
  await controller.stage({ ...plan, visit: 3 }, 2, 110_000, 100);
  expect(packets[1].getUint8(0)).toBe(11);
});
