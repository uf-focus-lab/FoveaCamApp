// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// calibrate-rig session: hands the capture sequence the cameras, the mirrors and
// the solver thread, and publishes what it reports.
// spec: docs/spec/application/calibrate-rig.md

import type { Point2d } from "core/Geometry";
import { ConnectorError, connectorError, TARGET_PROVIDER } from "@lib/connector/types";
import { resolveBaseline } from "@lib/calibration-data";
import { EXTRINSIC_STORE, INTRINSIC_STORE } from "@lib/calibration-records";
import { EYES, type Eye } from "@lib/eyes";
import { OUTPUT_OFF, type StatusView } from "@lib/motion-status";
import type { CalibratedTriple } from "@orchestrator/calibration";
import { holdExposure, type ExposureHold } from "@orchestrator/camera-settings";
import { modelledVolts, motionNode } from "@orchestrator/motion-node";
import { createLeaseStatus, useMotionLease, type MotionSession } from "@orchestrator/motion-session";
import { ownGraph, type OwnedGraph } from "@orchestrator/graph";
import { defineResourceSession, type ResourceScope } from "@orchestrator/resource-session";
import type { ServerSession } from "@orchestrator/runtime";
import { findPlatform } from "@orchestrator/platform-link";
import { subscribe, subscribeDirectory } from "@orchestrator/store-hub";
import { newSaveFolder } from "@orchestrator/save-directory";
import { hostNowNs } from "@orchestrator/time-align";
import { openTriple } from "@orchestrator/triple-app";
import { until } from "@orchestrator/until";
import { applicationOf, baselineOf, controllerMark, resend, savedRunOf, type RigApplication, type RunBaseline } from "./apply";
import { createCaptureSequence, type CaptureRig } from "./capture-sequence";
import { calibrateRig, NOT_READY, NO_PLATFORM, NONE_SEEN, type RigFault, type RigPlatform, type RigRun, type RigSeen, type Role } from "./contract";
import { createDetectorFeed, type DetectorFeed } from "./detector-feed";
import { createEvidenceLog } from "./evidence";
import { rigGraph, ROLES } from "./graph";
import { createRigSolver } from "./rig-solver";

/** Both modelled mirrors this close to their target, for this long, stand still. */
const SETTLED_V = 0.05, SETTLED_MS = 120, SETTLE_TIMEOUT_MS = 3_000;
/** Part of the mirror's voltage range a run uses. */
const RANGE_MARGIN = 0.98;

/** The rig as `start` needs it, and why it cannot be used. */
function rigBlock(t: { cameras: boolean | null; controller: boolean; lens: boolean; aimable: boolean }): RigFault | null {
  if (t.cameras === false) return { code: "no_cameras", message: "The L, C and R cameras are not all connected, or another app holds them. Connect them, then reopen the app." };
  if (!t.cameras) return NOT_READY;
  if (!t.controller) return { code: "no_controller", message: "The mirror controller is not connected." };
  if (!t.lens) return { code: "no_lens", message: "The wide camera has no saved lens. Run its Intrinsic calibration once." };
  return t.aimable ? null : NOT_READY;
}

function startBlock(t: { rig: RigFault | null; display: boolean; platform: RigPlatform; motion_status: StatusView | null; running: boolean }): RigFault | null {
  if (t.running) return { code: "busy", message: "A run is in progress." };
  if (t.rig) return t.rig;
  if (!t.display) return { code: "no_display", message: "No TeleCanvas display is connected." };
  if (t.motion_status?.kind === "halted") return { code: "halted", message: OUTPUT_OFF };
  if (t.platform.state === "unavailable") return { code: "unavailable", message: `${t.platform.name}: ${t.platform.reason}` };
  if (t.platform.state === "ambiguous") return { code: "ambiguous_platform", message: t.platform.reason };
  return null;
}

export default function calibrateRigSession(): ServerSession<typeof calibrateRig> {
  return defineResourceSession("calibrate-rig", calibrateRig, (s) => {
    let triple: CalibratedTriple | null = null;
    let session: MotionSession | null = null;
    let graph: OwnedGraph | null = null;
    let aimed: Record<Eye, Point2d> | null = null;
    const motionStatus = createLeaseStatus("calibrate-rig", (motion_status) => { s.telemetry({ motion_status }); judge(); });

    const display = () => s.connectors.peers().some(p => p.peer === TARGET_PROVIDER && p.list.some(c => c.name === "show" && c.unavailable === null));
    const platform = (): RigPlatform => {
      try {
        return { state: "ready", name: findPlatform(() => s.connectors).name, reason: "" };
      } catch (error) {
        const { code, message } = connectorError(error);
        if (code === "no_platform") return NO_PLATFORM;
        if (code === "ambiguous_platform") return { state: "ambiguous", name: "", reason: message };
        const [name, ...reason] = message.split(": ");
        return { state: "unavailable", name: name!, reason: reason.join(": ") };
      }
    };
    /** Null until the cameras were looked for. */
    let cameras: boolean | null = null;
    const rig = () => rigBlock({ cameras, controller: motionNode().connected, lens: !!triple?.undistort, aimable: !!session?.aimable });
    const blocked = (running = sequence.active || writing) =>
      startBlock({ rig: rig(), display: display(), platform: platform(), motion_status: motionStatus.current(), running });
    let last = "";
    const judge = () => {
      const now = { blocked: blocked(), platform: platform(), saved: saved?.view ?? null }, key = JSON.stringify(now);
      if (key === last) return;
      last = key;
      s.telemetry({ ready: !rig(), ...now });
    };

    let seen: RigSeen = NONE_SEEN;
    let application: RigApplication | null = null, writing = false, compared: RigRun["result"] = null, baseline: RunBaseline | null = null;
    let saved: Awaited<ReturnType<typeof savedRunOf>> = null, mark = "", lookUp = 0;
    /** Compares each solve with the saved calibration once. */
    async function compare({ result, scale }: RigRun, reverted = false): Promise<void> {
      if (result === compared) return;
      compared = result;
      application = null;
      s.telemetry({ apply: null });
      const { solution } = sequence;
      if (!result || !solution || !scale || !triple || !baseline) return;
      const next = await applicationOf(solution, scale, triple, baseline, reverted);
      if (compared !== result) return;
      application = next;
      s.telemetry({ apply: next.view });
    }
    async function lookUpSaved(): Promise<void> {
      mark = controllerMark();
      const nth = ++lookUp, found = triple && await savedRunOf(triple);
      if (nth !== lookUp) return;
      saved = found;
      judge();
    }
    /** Anything stored anew may be what the last run wrote. */
    const storedAnew = () => { if (!writing) lookUpSaved().catch(error => s.fail(`The last saved run cannot be read: ${connectorError(error).message}`)); };
    /** One write at a time, never beside a run. */
    async function changeCalibration(write: () => Promise<void>): Promise<void> {
      if (sequence.active || writing) throw new ConnectorError("busy", "A run is in progress.");
      writing = true;
      judge();
      try {
        await write();
      } finally {
        writing = false;
        await lookUpSaved();
        s.telemetry({ apply: application?.view ?? null });
      }
    }

    const sequence = createCaptureSequence({
      connectors: () => s.connectors,
      blocked: () => blocked(writing),
      open: openRig,
      solver: createRigSolver,
      evidence: async () => createEvidenceLog(await newSaveFolder("calibrate-rig")),
      publish(run) {
        s.telemetry({ run });
        judge();
        compare(run).catch(error => s.fail(`The result cannot be compared with the saved calibration: ${connectorError(error).message}`));
      },
      seen(camera, dots) {
        seen = { ...seen, [camera]: dots.flatMap(({ x, y }) => [Math.round(x), Math.round(y)]) };
        s.telemetry({ seen });
      },
      sleep: (ms, signal) => new Promise((resolve, reject) => {
        const end = () => { clearTimeout(timer); reject(signal.reason); }, timer = setTimeout(() => { signal.removeEventListener("abort", end); resolve(); }, ms);
        if (signal.aborted) end();
        else signal.addEventListener("abort", end, { once: true });
      }),
    });
    async function openRig(): Promise<CaptureRig> {
      baseline = await baselineOf(triple!);
      session!.steerable(); // `start` is the operator's command
      const t = triple!, held = session!, undistort = t.undistort!, { leases } = t, limits = held.lease.limits();
      if (!limits) throw new ConnectorError("not_ready", "The mirrors' voltage range is unknown.");
      const feeds = {} as Record<Role, DetectorFeed>, holds: Partial<Record<Role, ExposureHold>> = {}, exposureUs: Record<Role, number> = { C: 0, L: 0, R: 0 };
      const close = async () => {
        const failures: string[] = [];
        aimed = null;
        const ends = ROLES.map(role => feeds[role]?.close());
        graph?.apply(rigGraph(t, null));
        await Promise.all(ROLES.map(async (role, i) => {
          await ends[i]?.catch(error => failures.push(String(error)));
          failures.push(...(await holds[role]?.restore() ?? []).map(what => `${role} ${what}`));
        }));
        if (failures.length) throw new ConnectorError("not_restored", `Cameras not restored: ${failures.join(", ")}`);
      };
      try {
        for (const role of ROLES) {
          feeds[role] = createDetectorFeed(leases[role].camera.serial);
          holds[role] = holdExposure(leases[role]);
        }
      } catch (error) {
        await close().catch(() => {});
        throw error;
      }
      const steering = (eye: Eye) => ({
        toVolts: (angle: Point2d) => t.conv.A2V[eye](angle),
        toAngle: (volts: Point2d) => t.conv.V2A[eye](volts),
        reachVolts: RANGE_MARGIN * limits[eye].rangeVolts,
      });
      const gain = (role: Role) => { const { camera } = leases[role]; return camera.gain_available ? camera.gain_range : { min: 0, max: 0 }; };
      const voltsAt = (eye: Eye, ns: bigint) => modelledVolts(held.lease.poseAt(ns), eye);
      return {
        baselineMm: resolveBaseline(baseline.inForce),
        direction(px) {
          const { x, y } = undistort.angular([px], true)[0]!;
          return { x: Math.tan(x), y: Math.tan(y) };
        },
        steering: { L: steering("L"), R: steering("R") },
        gainRange: { C: gain("C"), L: gain("L"), R: gain("R") },
        now: hostNowNs,
        setLayout(layout) {
          graph!.apply(rigGraph(t, layout));
          for (const role of ROLES) feeds[role].restart();
        },
        next: (role, after, signal) => feeds[role].next(after, exposureUs[role], signal),
        async expose(role, us, gainDb) {
          await holds[role]!.set(us, gainDb);
          exposureUs[role] = leases[role].camera.exposure;
        },
        halted: () => held.halted,
        async point(volts, signal) {
          const stopped = () => !motionNode().connected ? new ConnectorError("not_ready", "The controller disconnected.") : held.halted ? new ConnectorError("halted", OUTPUT_OFF) : null;
          const before = stopped();
          if (before) throw before;
          aimed = volts;
          if (!held.follow("both", { volts: [volts.L, volts.R] })) throw stopped() ?? new ConnectorError("refused", "The mirrors refused this direction.");
          let since: number | null = null;
          await until(() => {
            const end = stopped();
            if (end) throw end;
            const now = hostNowNs(), there = EYES.every(eye => {
              const at = voltsAt(eye, now);
              return at && Math.hypot(at.x - volts[eye].x, at.y - volts[eye].y) <= SETTLED_V;
            });
            if (!there) since = null;
            return there && Date.now() - (since ??= Date.now()) >= SETTLED_MS;
          }, { timeoutMs: SETTLE_TIMEOUT_MS, waitingFor: "mirrors at rest", signal });
        },
        voltsAt,
        close,
      };
    }

    async function activate(scope: ResourceScope): Promise<void> {
      cameras = null;
      judge();
      const t = await openTriple(scope, s);
      if (scope.cancelled) return;
      cameras = !!t;
      if (!t) return judge();
      triple = t;
      scope.defer(() => { triple = null; });
      graph = ownGraph(scope, "calibrate-rig");
      graph.apply(rigGraph(t, null));
      scope.defer(() => { graph = null; });
      session = useMotionLease(scope, {
        owner: "calibrate-rig", triple: t, outputOff: motionStatus.halted,
        aim() { if (aimed) session?.follow("both", { volts: [aimed.L, aimed.R] }); },
      });
      scope.defer(() => { session = null; aimed = null; });
      scope.defer(s.connectors.onPeers(judge));
      const timer = setInterval(() => {
        judge();
        if (mark !== controllerMark()) storedAnew();
      }, 200);
      scope.defer(() => clearInterval(timer));
      scope.defer(() => sequence.stop("The app closed.", false));
      judge();
      scope.defer(() => { saved = null; });
      scope.defer(subscribe(t.configPath, storedAnew));
      for (const store of [EXTRINSIC_STORE, INTRINSIC_STORE]) scope.defer(subscribeDirectory(store, storedAnew));
      storedAnew();
    }

    return {
      activate,
      idle() {
        sequence.reset();
        last = "";
        seen = NONE_SEEN;
        application = compared = baseline = null;
        s.resetTelemetry(["ready", "blocked", "platform", "run", "seen", "apply", "saved"]);
        motionStatus.set(null);
      },
      commands: {
        start: (options, ctx) => sequence.start(options ?? {}, ctx),
        stop: () => sequence.stop(),
        async nextPlacement() {
          if (sequence.state.phase === "waiting" && !session?.steerable()) throw new ConnectorError("halted", OUTPUT_OFF);
          sequence.nextPlacement();
        },
        async status() { return sequence.state; },
        apply: () => changeCalibration(async () => {
          if (!application) throw new ConnectorError("nothing_solved", "There is no result to save.");
          await application.write();
        }),
        revert: () => changeCalibration(async () => {
          if (!saved) throw new ConnectorError("nothing_saved", "There is no earlier calibration to go back to.");
          const own = !!application && (application.view.saved || application.view.reverted);
          await saved.revert();
          compared = null;
          await compare(sequence.state, own);
        }),
        resend: () => changeCalibration(() => resend(triple!)),
      },
      moves: ["start", "nextPlacement"],
      expose(_state, telemetry) {
        // `apply`, `revert` and `resend` change how every app steers, so only the app itself offers them.
        return {
          start: telemetry.ready ? telemetry.blocked?.message ?? null : "The app is not ready.",
          stop: null,
          nextPlacement: telemetry.run.phase !== "waiting" ? "The run does not wait for the operator."
            : telemetry.motion_status?.kind === "halted" ? OUTPUT_OFF : null,
          status: null,
        };
      },
      busy: () => (sequence.active ? "calibration run in progress" : writing ? "calibration being saved" : null),
    };
  });
}
