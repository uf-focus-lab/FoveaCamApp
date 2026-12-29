// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { setImmediate as yieldTurn, setTimeout as sleep } from "node:timers/promises";
import { Protocol } from "core/Controller";
import { errorMessage } from "@lib/util/errors";
import type { Calibration, ExposureRecord, MirrorRecord } from "core/Motion";
import { activeController } from "@orchestrator/controller";
import { endsPrograms, motionNode, type LeaseFault } from "@orchestrator/motion-node";
import { ExposureJoin } from "@lib/exposure-record";
import { hostNowNs } from "@orchestrator/time-align";
import { sizeOf } from "@orchestrator/graph-nodes";
import { connectedRoles, matchTriple, retryUntil, type CameraLease } from "@orchestrator/registry";
import { rawPipeSpec } from "@orchestrator/pipe-spec";
import { ownGraph } from "@orchestrator/graph";
import { readRaw } from "./graph";
import { leaseCalibratedTriple } from "@orchestrator/calibration";
import { identityCalibration as rawVolts } from "@lib/motion-calibration";
import { storedCalibrationFor } from "@orchestrator/controller-calibration";
import { report } from "@orchestrator/diagnostics";
import { armVisitCameras, holdTriggeredCameras } from "@orchestrator/camera-settings";
import { exposureMismatch } from "@lib/camera-timing";
import { steer } from "./aim";
import type { RigBlock, RigIdentity } from "./contract";
import { alignmentPose, locateWideLed, refineAlignment, WideMiss } from "./live-alignment";
import { drainPreview, openLiveCamera, type LiveCamera, type LiveFrame } from "./live-camera";
import type { Pt } from "./procedure";
import { LINK_LOST, motionFaultTitle } from "@lib/motion-status";
import { assertCommandWithin, assertPoseWithin, assertWithinEnvelope, mirrorCut, NOT_BASELINE, type EyeTiming, type Exposure, type ExposureSide, type Rig } from "./rig";
import { aimLimitOf, LIVE_EYES, measurementEyes, NEUTRAL, type LiveEye, type LiveSettings } from "./study";
import type { DynamicsRaster } from "./types";

const STREAMS = { L: "L", R: "R" } as const;
/** How long a Start waits for a just re-armed controller to permit actuation. */
const REARM_SETTLE_MS = 1500;
/** How long a frame waits for its exposure record. */
const JOIN_HOLD_NS = 1_000_000_000n;
/** Frames held per eye for records still on their way; the observed lag is 5–24. */
const HELD_FRAMES = 48;
export const AUTO_ALIGN_NEEDS = "Auto-align needs the wide camera's intrinsic calibration and the L/R extrinsic calibration; " +
  "calibrate them, or turn Auto-align off and place the LED by hand";



function sideOf(eye: NonNullable<ExposureRecord["left"]>, dPerVolt: number): ExposureSide {
  return {
    riseUs: Number(eye.riseUs), fallUs: Number(eye.fallUs),
    segments: eye.segments.map(s => ({ tUs: Number(s.tUs), durationUs: s.durationUs, p0: s.p0, p1: s.p1, p2: s.p2, p3: s.p3 })),
    mirror: eye.mirror.map(m => ({ tUs: Number(m.tUs), x: m.x / dPerVolt, y: m.y / dPerVolt })),
  };
}

/** What a run needs and does not find; leases nothing. */
export async function rigBlock(): Promise<RigBlock | null> {
  if (!activeController()?.connected) return { code: "no_controller", message: "Connect the controller" };
  const found = new Set((await connectedRoles()).values()), missing = (["L", "C", "R"] as const).filter(role => !found.has(role));
  if (!missing.length) return null;
  return { code: "no_cameras", message: missing.length === 1 ? `Connect the ${missing[0]} camera` : `Connect the ${missing.slice(0, -1).join(", ")} and ${missing.at(-1)} cameras` };
}

/** Leases the controller, cameras and mirrors for one calibration run.
 *  Every lease taken is released by `close`, also when opening fails. */
export async function openHardwareRig(settings: LiveSettings,
                                      signal: AbortSignal, onIdentity: (identity: RigIdentity) => void): Promise<Rig> {
  const cleanups: Array<() => void | Promise<void>> = [];
  const close = async () => {
    const failures: string[] = [];
    for (const undo of cleanups.splice(0).reverse()) {
      try { await undo(); } catch (error) { failures.push(errorMessage(error)); }
    }
    if (failures.length) throw new Error("Rig restoration failed. " + failures.join(", "));
  };
  try {
    const controller = activeController();
    if (!controller?.connected || !controller.serialNumber) throw new Error("Connect the controller");
    const auto = settings.autoAlign !== false;
    const triple = auto ? await leaseCalibratedTriple().catch(error => {
      throw new Error(AUTO_ALIGN_NEEDS + " · " + errorMessage(error));
    }) : null;
    if (auto && !triple) throw new Error("Connect the configured L/C/R camera rig");
    const leases = triple?.leases ?? await retryUntil(matchTriple);
    if (!leases) throw new Error("Connect the configured L/C/R camera rig");
    cleanups.push(() => { for (const lease of Object.values(leases)) lease.release(); });
    if (triple && !triple.undistort?.focal) throw new Error(AUTO_ALIGN_NEEDS + " · the wide camera has no intrinsic calibration");
    signal.throwIfAborted();
    const serials = { C: leases.C.camera.serial, L: leases.L.camera.serial, R: leases.R.camera.serial };
    const records = await storedCalibrationFor(serials).catch(error => {
      report("calibrate-dynamics", `Could not read controller records (${errorMessage(error)})`, "warning");
      return null;
    });
    const stored = { L: records?.mirror?.[0] ?? null, R: records?.mirror?.[1] ?? null };

    const readers = {} as Record<LiveEye, LiveCamera>;
    const graph = ownGraph({ defer: cleanup => void cleanups.push(cleanup) }, "calibrate-dynamics");
    const reading = new Set<LiveEye | "C">();
    const openRing = (role: LiveEye | "C") => {
      reading.add(role);
      const ring = readRaw(graph, leases, reading)[role]!;
      return { ring, close() { reading.delete(role); readRaw(graph, leases, reading); } };
    };
    const hold = holdTriggeredCameras(leases);
    cleanups.push(() => hold.restoreOrThrow());
    for (const eye of LIVE_EYES) {
      const lease = leases[eye];
      await configurePreview(eye, lease, settings);
      readers[eye] = openLiveCamera(openRing(eye).ring);
      cleanups.push(readers[eye].close);
      signal.throwIfAborted();
    }
    const wideSpec = rawPipeSpec(leases.C.camera, undefined, 10);
    const wideSize = { width: wideSpec.width, height: wideSpec.height, max: 2 ** wideSpec.significantBits - 1 };
    const firmware = controller.firmware;
    const identity: RigIdentity = { controllerSerial: controller.serialNumber, cameraSerials: serials,
      firmware: firmware ? [firmware.major, firmware.minor, firmware.patch].join(".") : "unknown", profile: null };

    // A disarm latches the output off until the operator re-arms it: say why instead of failing on the latch.
    // A Start right after Re-arm can arrive before the controller reports the output on: wait for it briefly.
    for (const until = performance.now() + REARM_SETTLE_MS; !motionNode().actuationPermitted && performance.now() < until;)
      await sleep(50, undefined, { signal });
    if (!motionNode().actuationPermitted) throw mirrorCut(controller.state?.disarm ?? "unknown");
    /** Why the drivers went off: nothing moves the mirrors from then on. */
    let ended: Error | null = null;
    const cutAbort = new AbortController();
    const end = (why: Error) => cutAbort.abort(ended ??= why);
    cleanups.push(controller.onDisarmed(reason => end(mirrorCut(reason))));
    const lease = motionNode().acquire("calibrate-dynamics", { profile: "baseline" });
    cleanups.push(() => lease.release());
    cleanups.push(async () => {
      lease.halt();
      // A cut leaves the mirrors at rest, and nothing may move them until a command.
      if (!ended) await steer(lease, NEUTRAL, AbortSignal.timeout(2_000)).catch(() => {});
    });
    let lastFault: LeaseFault | null = null;
    // Each plan flies under fresh visit ids, so a late exposure of the last plan never takes a role in this one.
    let visitIdBase = 0;
    cleanups.push(lease.onFault(f => {
      lastFault = f;
      // Whatever stops the mirrors ends the run too: its next step would move them.
      if (!endsPrograms(f)) return;
      end(f.kind === "closed" ? new Error(LINK_LOST) : f.source === "planner" ? new Error(motionFaultTitle(f.kind)) : mirrorCut(controller.enabled ? "host" : controller.state?.disarm ?? "unknown"));
    }));
    const identityCalibration = rawVolts();
    lease.setCalibration(identityCalibration);
    await lease.energize();
    signal.throwIfAborted();
    const checkProfile = () => {
      const profile = controller.grant.profile === "baseline" ? "baseline" : "lifted";
      if (profile !== identity.profile) onIdentity({ ...identity, profile });
      identity.profile = profile;
      if (identity.profile !== "baseline") throw new Error(NOT_BASELINE);
    };
    checkProfile();
    await steer(lease, NEUTRAL, signal);
    const dPerVolt = Protocol.Limits.D_PER_VOLT;
    const limits = lease.limits();
    const voltageLimit = Math.min(Protocol.Limits.DIFFERENTIAL_VOLTS, ...(limits ? [limits.L.rangeVolts || Infinity, limits.R.rangeVolts || Infinity] : []));
    const envelopeV = Math.min(aimLimitOf(settings), voltageLimit);
    const slews = limits ? [limits.L.slewVoltsPerMs, limits.R.slewVoltsPerMs].filter(v => v > 0) : [];
    const gainDb = { L: leases.L.camera.gain, R: leases.R.camera.gain };
    const gainRange = { L: leases.L.camera.gain_range, R: leases.R.camera.gain_range };

    let commandListener: ((peak: Record<LiveEye, number>) => void) | null = null;
    const rig: Rig = {
      watchCommand(cb) { commandListener = cb; },
      identity, stored, dPerVolt, voltageLimit, envelopeV, slewVPerMs: slews.length ? Math.min(...slews) : null,
      gainDb, gainRange, baselineMm: triple?.baselineMm ?? 200,
      async setGain(eye, db) {
        const { camera } = leases[eye];
        const to = Math.min(gainRange[eye].max, Math.max(gainRange[eye].min, db));
        await leases[eye].reconfigure(() => {
          if (camera.gain_auto_available && camera.gain_auto !== "Off") camera.gain_auto = "Off";
          camera.gain = to;
        });
        gainDb[eye] = camera.gain;
      },
      size: { L: readers.L.size, R: readers.R.size, C: wideSize },
      nowNs: hostNowNs,
      steeringGain(eye, axis) {
        if (!triple) return undefined;
        const at = (v: number) => triple.conv.V2A[eye]({ x: axis === "x" ? v : 0, y: axis === "y" ? v : 0 })[axis];
        // One gain for a curved map: its chord across the aim range, bounded by the local slopes along it.
        const reach = Math.max(1, envelopeV - 0.5);
        const value = Math.abs(at(reach) - at(-reach)) / (2 * reach);
        const slopes = Array.from({ length: 9 }, (_, i) => (i / 4 - 1) * reach)
          .map(v => Math.abs(at(v + 0.5) - at(v - 0.5)));
        return { value, min: Math.min(value, ...slopes), max: Math.max(value, ...slopes) };
      },
      expectedSteps(eye, pose) {
        if (!triple) return null;
        try { return expectedSteps(triple, eye, pose); } catch { return null; }
      },
      async locateWide(wideSignal) {
        try {
          const found = await locateWideLed(leases.C, () => openRing("C"), settings, wideSignal);
          wideSize.max = found.max;
          return { spot: found, rejection: null, candidates: [], detail: "", raster: found.raster, message: "" };
        } catch (error) {
          const message = errorMessage(error);
          if (wideSignal.aborted) throw error;
          const seen = error as { raster?: DynamicsRaster; max?: number };
          if (seen.max) wideSize.max = seen.max;
          const raster = seen.raster ?? null;
          if (error instanceof WideMiss)
            return { spot: null, rejection: error.rejection, candidates: error.candidates, detail: error.detail, raster, message: "" };
          return { spot: null, rejection: "none", candidates: [], detail: "", raster, message };
        }
      },
      aimPose: (wide, distanceMm) => alignmentPose(triple!, wide, distanceMm, envelopeV, 0),
      refineAim: (eye, held, spot) => refineAlignment(triple!, eye, held, spot, envelopeV, 0),
      async hold(pose, holdSignal) {
        assertPoseWithin(pose, envelopeV);
        if (ended) throw ended;
        try { await steer(lease, pose, AbortSignal.any([holdSignal, cutAbort.signal])); }
        catch (error) { throw ended ?? error; }
      },
      cut: cutAbort.signal,
      preview: eye => readers[eye].preview(),
      resetPreview() { for (const eye of LIVE_EYES) readers[eye].resetPreview(); },
      async arm(armSignal) {
        const armed = await armVisitCameras(hold, leases, armSignal, gainDb);
        const timing = {} as Record<LiveEye, EyeTiming>;
        for (const eye of LIVE_EYES) {
          const { budget } = armed[eye];
          timing[eye] = { readoutUs: budget.readoutUs + budget.guardUs, minPulseUs: budget.minPulseUs, maxPulseUs: budget.maxPulseUs };
        }
        await drainPreview(LIVE_EYES.map(eye => readers[eye]), armSignal);
        return timing;
      },
      async expose(plan, take, done, exposeSignal, limitMs) {
        checkProfile();
        const eyes = measurementEyes(settings.eye);
        const base = visitIdBase;
        const visits = plan.visits.map((visit, i) => ({ ...visit, id: (visit.id ?? i) + base }));
        visitIdBase += Math.max(0, ...plan.visits.map((visit, i) => visit.id ?? i)) + 1;
        const recordsById = new Map<number, ExposureRecord>();
        const frames: Record<LiveEye, Map<number, LiveFrame>> = { L: new Map(), R: new Map() };
        const drop = (eye: LiveEye, sequence: number) => {
          const frame = frames[eye].get(sequence);
          if (!frame) return;
          frames[eye].delete(sequence);
          readers[eye].release(frame);
        };
        // Each eye's takes run in order; a frame stays held until its take settles.
        const chains: Record<LiveEye, Promise<void>> = { L: Promise.resolve(), R: Promise.resolve() };
        let takeFailure: unknown = null;
        const join = new ExposureJoin({
          streams: STREAMS,
          holdNs: JOIN_HOLD_NS,
          post({ exposureId, stream, sequence }) {
            const eye: LiveEye = stream === "left" ? "L" : "R";
            const record = recordsById.get(exposureId);
            const frame = frames[eye].get(sequence);
            const side = record && (eye === "L" ? record.left : record.right);
            const role = record?.visitId != null ? plan.roles.get(record.visitId - base) : undefined;
            if (!record || !side || !role || role.eye !== eye || record.status !== "Ok" || !frame) {
              drop(eye, sequence);
              return;
            }
            frames[eye].delete(sequence);
            const raster = readers[eye].rasterOf(frame);
            const exposure = { exposureId, role, side: sideOf(side, dPerVolt), raster: () => raster };
            chains[eye] = chains[eye].then(() => takeFailure ? undefined : take(exposure))
              .catch(error => { takeFailure ??= error; })
              .finally(() => readers[eye].release(frame));
          },
        });
        const off = lease.onExposure(record => {
          recordsById.set(record.id, record);
          if (recordsById.size > 512) recordsById.delete(recordsById.keys().next().value!);
          join.addRecord(record, hostNowNs());
        });
        const seq = { L: readers.L.latestSeq(), R: readers.R.latestSeq() };
        const peak: Record<LiveEye, number> = { L: 0, R: 0 };
        lastFault = null;
        assertWithinEnvelope(visits, envelopeV);
        try {
          const before = lease.commandPeaks();
          try { await lease.visits(visits, { repeat: true }); }
          catch (error) {
            const { code } = error as { code?: string };
            if (code === "Superseded") {
              await yieldTurn(); // the fault of a stop of the planner's own may still be on the way
              exposeSignal.throwIfAborted();
              throw ended ?? new Error("Exposure plan replaced by a newer mirror command");
            }
            throw Object.assign(new Error("Drive refused · " + (code ?? errorMessage(error))), { refused: true });
          }
          const until = performance.now() + limitMs;
          while (!done()) {
            if (ended) throw ended;
            await sleep(20, undefined, { signal: exposeSignal });
            const now = hostNowNs();
            for (const eye of eyes) {
              for (const frame of readers[eye].collect(seq[eye])) {
                seq[eye] = BigInt(frame.seq);
                frames[eye].set(frame.seq, frame);
                join.addFrame({ stream: eye, seq: frame.seq, logTimeNs: frame.atNs, tNs: frame.atNs }, now);
              }
              // A frame the join forgot never posts: its pixels go back with it.
              for (const [sequence, frame] of frames[eye])
                if (frames[eye].size > HELD_FRAMES || frame.atNs + JOIN_HOLD_NS < now) drop(eye, sequence); else break;
            }
            join.flush(now);
            await Promise.all(LIVE_EYES.map(eye => chains[eye]));
            if (takeFailure) throw takeFailure;
            const lanes = lease.commandPeaks();
            // Until a lane accepts this plan's program its peak is the last plan's.
            if (lanes) for (const eye of LIVE_EYES)
              if (!before || lanes[eye].revision !== before[eye].revision) peak[eye] = Math.max(peak[eye], lanes[eye].volts);
            commandListener?.({ ...peak });
            assertCommandWithin(peak, envelopeV);
            const failure = lastFault as LeaseFault | null;
            if (failure?.source === "actuation") throw new Error("Mirror output " + failure.kind + " · " + failure.detail);
            if (failure && failure.kind === "plan") throw new Error("Drive fault · " + failure.detail);
            if (performance.now() > until) return false;
          }
          return true;
        } finally {
          off();
          lease.halt();
          takeFailure ??= new Error("Exposure ended");
          await Promise.all(LIVE_EYES.map(eye => chains[eye]));
          for (const eye of LIVE_EYES) for (const sequence of [...frames[eye].keys()]) drop(eye, sequence);
        }
      },
      useMirror(pair: [MirrorRecord, MirrorRecord] | null) {
        const calibration: Calibration = pair
          ? { ...identityCalibration, id: "calibrate-dynamics/candidate-" + Date.now(), mirror: { records: pair } }
          : identityCalibration;
        lease.setCalibration(calibration);
      },
      checkProfile,
      close,
    };
    return rig;
  } catch (error) {
    await close().catch(failure => report("calibrate-dynamics", errorMessage(failure), "error"));
    throw error;
  }
}

/** Image displacement of a +1 V step on each axis at `pose`: the steering map
 *  turns the step into a mirror angle and the fovea homography into pixels;
 *  the LED image moves against the mirror. */
function expectedSteps(triple: NonNullable<Awaited<ReturnType<typeof leaseCalibratedTriple>>>, eye: LiveEye, pose: Pt) {
  const camera = triple.leases[eye].camera;
  const { width, height } = sizeOf(camera), center = { x: width / 2, y: height / 2 };
  const from = triple.conv.V2A[eye](pose);
  const h = triple.conv.A2H[eye](from);
  const project = ({ x, y }: Pt): Pt => {
    const w = h[6] * x + h[7] * y + h[8];
    return { x: (h[0] * x + h[1] * y + h[2]) / w, y: (h[3] * x + h[4] * y + h[5]) / w };
  };
  // Jacobian of the projection at the image centre, inverted.
  const p0 = project(center), px = project({ x: center.x + 1, y: center.y }), py = project({ x: center.x, y: center.y + 1 });
  const j = [px.x - p0.x, py.x - p0.x, px.y - p0.y, py.y - p0.y];
  const det = j[0] * j[3] - j[1] * j[2];
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return null;
  const step = (dv: Pt) => {
    const to = triple.conv.V2A[eye]({ x: pose.x + dv.x, y: pose.y + dv.y });
    const da = { x: -(Math.tan(to.x) - Math.tan(from.x)), y: -(Math.tan(to.y) - Math.tan(from.y)) };
    const v = { x: (j[3] * da.x - j[1] * da.y) / det, y: (-j[2] * da.x + j[0] * da.y) / det };
    const n = Math.hypot(v.x, v.y);
    if (!(n > 0)) throw new Error("Degenerate steering step");
    return { x: v.x / n, y: v.y / n };
  };
  return { x: step({ x: 0.1, y: 0 }), y: step({ x: 0, y: 0.1 }) };
}

async function configurePreview(eye: LiveEye, lease: CameraLease, settings: LiveSettings) {
  const { camera } = lease;
  await lease.reconfigure(() => {
    if (camera.getExposureMode() !== "Timed" && !camera.setExposureMode("Timed"))
      throw new Error(eye + " camera refused Timed preview");
    if (camera.exposure_auto !== "Off") camera.exposure_auto = "Off";
    const us = Math.round(1e6 / settings.hz);
    camera.exposure = us;
    if (exposureMismatch(camera.exposure, us)) throw new Error(eye + " camera refused preview exposure");
    if (!camera.gain_available || settings.gainDb < camera.gain_range.min || settings.gainDb > camera.gain_range.max)
      throw new Error(eye + " camera cannot set this gain");
    if (camera.gain_auto_available) camera.gain_auto = "Off";
    camera.gain = settings.gainDb;
    if (Math.abs(camera.gain - settings.gainDb) > 0.6) throw new Error(eye + " camera refused preview gain");
  });
}
