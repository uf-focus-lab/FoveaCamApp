// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The session of each app; a process builds the one it was forked for. Imported and built
// without an await: what MAIN sent since the fork waits in the port until `index.ts` listens.
// spec: docs/spec/orchestration/sessions.md#visit

import { APP_REGISTRY, type AppId } from "@lib/windows";
import liveViewSession from "@modules/single-capture/session";
import manageCamerasSession from "@modules/manage-cameras/session";
import manualControlSession from "@modules/manual-control/session";
import mirrorLinkSession from "@modules/mirror-link/session";
import multiFoveaSession from "@modules/multi-fovea/session";
import disparityScopeSession from "@modules/disparity-scope/session";
import splitTrackingSession from "@modules/split-tracking/session";
import calibrateIntrinsicSession from "@modules/calibrate-intrinsic/session";
import calibrateDynamicsSession from "@modules/calibrate-dynamics/session";
import calibrateDriftSession from "@modules/calibrate-drift/session";
import calibrateRigSession from "@modules/calibrate-rig/session";
import calibrateDistortionSession from "@modules/calibrate-distortion/session";
import calibrateExtrinsicSession from "@modules/calibrate-extrinsic/session";
import { postToMain } from "./main-link.js";
import type { ServerSession } from "./runtime.js";

export interface AppSession {
  session: ServerSession<any>;
  /** What the end waits for once the sessions drained. */
  afterDrain?(): unknown;
}
type WithSession = { [Id in AppId]: (typeof APP_REGISTRY)[Id]["session"] extends string ? Id : never }[AppId];

const BUILD: Record<WithSession, () => AppSession> = {
  "single-capture": () => ({ session: liveViewSession() }),
  "manage-cameras": () => ({ session: manageCamerasSession() }),
  "manual-control": () => ({ session: manualControlSession() }),
  "mirror-link": () => {
    const session = mirrorLinkSession();
    return { session, afterDrain: () => session.closeCheckerCollections() };
  },
  "multi-fovea": () => ({
    session: multiFoveaSession((path) => postToMain({ type: "recording:finished", path })),
  }),
  "disparity-scope": () => ({ session: disparityScopeSession() }),
  "split-tracking": () => ({ session: splitTrackingSession() }),
  "calibrate-intrinsic": () => ({ session: calibrateIntrinsicSession() }),
  "calibrate-dynamics": () => ({ session: calibrateDynamicsSession() }),
  "calibrate-drift": () => ({ session: calibrateDriftSession() }),
  "calibrate-rig": () => ({ session: calibrateRigSession() }),
  "calibrate-distortion": () => ({ session: calibrateDistortionSession() }),
  "calibrate-extrinsic": () => ({ session: calibrateExtrinsicSession() }),
};

/** Null for an app without a session. */
export function buildAppSession(app: string | undefined): AppSession | null {
  if (!app || !Object.hasOwn(APP_REGISTRY, app)) throw new Error(`Forked for ${app ? `an unknown app, ${app}` : "no app"}`);
  return APP_REGISTRY[app as AppId].session === null ? null : BUILD[app as WithSession]();
}
