import { Device } from "core/Controller";
import type { MirrorRecord } from "core/Motion";
import { bindingRecordBytes, commitRecord, mirrorRecordBytes, recordId } from "../../../core/test/support/motion-controller-records.ts";
import { world } from "./clock.mjs";
import { sleep } from "./sim.ts";

const SERIALS: [number, number, number] = [201, 202, 203];

/** The real firmware where a test asks for the fake one. */
export class MotionController {
  readonly path = "virtual";

  /** With `records`, the controller's store holds them, bound. */
  static async start({ records }: { grantLifted?: boolean; records?: [MirrorRecord, MirrorRecord] } = {}) {
    if (records) {
      const device = new Device("virtual"), ids = { L: recordId("mirror-L"), R: recordId("mirror-R") };
      await device.verifyVersion();
      await commitRecord(device, mirrorRecordBytes(records[0], "L", SERIALS[0], ids.L)); await sleep(110);
      await commitRecord(device, mirrorRecordBytes(records[1], "R", SERIALS[1], ids.R)); await sleep(110);
      await commitRecord(device, bindingRecordBytes(SERIALS, ids, recordId("binding"))); await sleep(110);
      await device.bind({ serials: SERIALS });
      device.close();
    }
    return new MotionController();
  }
  async query() { return { lanes: (world.underruns() as number[]).map((underruns) => ({ underruns })) }; }
  async eval(lane: number, t: number[]) { return world.played(lane, t) as { x: number; y: number }[]; }
  controllerUs(hostNs: bigint) { return world.controllerUs(Number(hostNs) / 1e6) as number; }
  async stop() {}
}
