// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// support/motion-controller.ts on the virtual core: the real firmware where a
// test asks for the fake one, until that test speaks to the world itself.
import { Device, Protocol } from "core/Controller";
import type { MirrorRecord } from "core/Motion";
import { bindingRecordBytes, commitRecord, mirrorRecordBytes, recordId } from "../../../core/test/support/motion-controller-records.ts";
import { type LogEntry, type Property, world } from "../../../core/test/support/world.ts";
import { sleep } from "./sim.ts";

const SERIALS: [number, number, number] = [201, 202, 203];
const PROPERTY: Record<number, Property> = { 2: "STATE", 3: "ENABLE", 6: "SEGMENTS", 7: "TRIGGERS", 8: "HALT", 14: "REPEAT" };
const PROP = Object.fromEntries(Object.entries(PROPERTY).map(([code, name]) => [name, Number(code)]));
const AXIS = { resonanceHz: 317, q: 13, gainRadPerVolt: 1 / 1100, delayUs: 25, tiltLimitRad: 0.2 };
const LIFTED: MirrorRecord = {
  x: AXIS, y: AXIS, voltageLimit: 150, slewVoltsPerMs: 8,
  filter: { model: "bessel5", measuredHz: 120, profileHz: [120, 1000], cornerPerSetting: 0.6 },
};
type Values = { skewPpm?: number; ackJitterUs?: number; ackDelayUs?: number };

export class MotionController {
  readonly path = "virtual";
  private readonly from = world.log().length;
  private readonly seen: LogEntry[] = [];
  private slow?: ReturnType<typeof world.wire>;
  private values: Values = {};

  /** With `records`, the controller's store holds them, bound; it grants no lifted profile without. */
  static async start({ grantLifted = true, records = grantLifted ? [LIFTED, LIFTED] : undefined, ...values }: Values & { grantLifted?: boolean; records?: [MirrorRecord, MirrorRecord] } = {}) {
    if (records) {
      const device = new Device("virtual"), ids = { L: recordId("mirror-L"), R: recordId("mirror-R") };
      await device.verifyVersion();
      await commitRecord(device, mirrorRecordBytes(records[0], "L", SERIALS[0], ids.L)); await sleep(110);
      await commitRecord(device, mirrorRecordBytes(records[1], "R", SERIALS[1], ids.R)); await sleep(110);
      await commitRecord(device, bindingRecordBytes(SERIALS, ids, recordId("binding"))); await sleep(110);
      await device.bind({ serials: SERIALS });
      device.close();
    }
    for (const cam of ["L", "R"] as const) world.camera(cam, { strobe: { riseUs: 20 } });
    const it = new MotionController();
    await it.set(values);
    return it;
  }
  async set(values: Values) {
    this.values = { ...this.values, ...values };
    const { skewPpm, ackDelayUs = 0, ackJitterUs = 0 } = this.values;
    if (values.skewPpm !== undefined) world.skew(skewPpm!);
    this.slow?.end();
    if (ackDelayUs || ackJitterUs) this.slow = world.wire({ frame: "reply", fate: "hold", ms: ackDelayUs / 1000, jitterMs: ackJitterUs / 1000, times: Infinity });
    return true;
  }
  async query() {
    const log = this.log(), told = world.controller();
    const answers = new Map(log.filter((f) => f.frame === "reply").map((f) => [`${f.property} ${f.sequence}`, f.status]));
    const asked = (...of: string[]) => log.filter((f) => f.frame === "request" && f.fate === "pass" && of.includes(f.property))
      .map((f) => ({ ...f, status: answers.get(`${f.property} ${f.sequence}`) ?? 0 }));
    const replies = (fate: LogEntry["fate"]) => log.filter((f) => f.frame === "reply" && f.fate === fate).map((f) => ({ prop: PROP[f.property]!, seq: f.sequence, at: f.atUs }));
    return { ...told, log: {
      segments: asked("SEGMENTS", "REPEAT"), triggers: asked("TRIGGERS"), halts: asked("HALT").map((f) => f.atUs),
      exposures: log.filter((f) => f.property === "EXPOSURE"), lateFires: log.filter((f) => f.property === "EXPOSURE" && f.status === Protocol.Status.Late).map((f) => ({ id: f.id!, open: 1e6, queuedAt: 0, firedAt: 2e6 })),
      droppedReplies: replies("drop"),
      heldReplies: this.values.ackJitterUs ? replies("hold").slice(-this.holds) : replies("hold"),
      corrupted: log.filter((f) => f.fate === "corrupt").map((f) => ({ prop: PROP[f.property] ?? 9, seq: f.sequence, id: f.id ?? null, at: f.atUs })),
    } };
  }
  private log() {
    for (const f of world.log(this.from + this.seen.length)) this.seen.push(f);
    return this.seen;
  }
  private holds = 0;
  async holdReply(prop: number, us: number) {
    this.holds++;
    // Ahead of the jitter that every reply has.
    this.slow?.end();
    world.wire({ frame: "reply", property: PROPERTY[prop], fate: "hold", ms: us / 1000 });
    return this.set({});
  }
  async dropReply(prop: number) { return world.wire({ frame: "reply", property: PROPERTY[prop], fate: "drop" }), true; }
  async corruptReply(prop: number) { return world.wire({ frame: "reply", property: PROPERTY[prop], fate: "corrupt" }), true; }
  async corruptRecord(whileHeld = false) { return world.wire({ frame: "push", property: "EXPOSURE", fate: "corrupt", whileHeld }), true; }
  async refuseNext() { return world.wire({ frame: "request", property: "SEGMENTS", fate: "refuse", status: Protocol.Status.Slew, reason: "check" }), true; }
  async stall(ms: number) { return world.stall("controller", ms), true; }
  async stallLoop(ms: number) { return world.stall("loop", ms), true; }
  async eval(lane: 0 | 1, t: number[]) { return world.played(lane, t); }
  controllerUs(hostNs: bigint) { return world.controllerUs(hostNs); }
  async resetDepth() { return true; }
  async stop() { this.slow?.end(); }
}
