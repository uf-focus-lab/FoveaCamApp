// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { MotionSession } from "@orchestrator/motion-session";
import type { Rig } from "@orchestrator/rig-app";
import type { ScanRun } from "./scan-run";

/** Leases the mirrors a scan flies on. Closing runs this in reverse: `stopScan` ends while the lease
 *  and the cameras are live, then `forget`, then the mirrors go (spec §teardown). */
export function takeMirrors(rig: Rig, options: Parameters<Rig["mirrors"]>[0], scan: Pick<ScanRun, "onExposure" | "onFault">,
  forget: () => void, stopScan: () => Promise<void>): MotionSession {
  const motion = rig.mirrors(options);
  rig.scope.defer(forget);
  rig.scope.defer(motion.lease.onExposure(scan.onExposure));
  rig.scope.defer(motion.lease.onFault(scan.onFault));
  rig.scope.defer(stopScan);
  return motion;
}
