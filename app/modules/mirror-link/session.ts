// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// MirrorLink session — a calibrated L/C/R triple whose two fovea mirrors trace
// a periodic SCAN PATTERN (ring / sawtooth / snake) around a hand-aimed center.
// Each eye streams its pattern through the motion node; the fovea exposures
// are timed triggers at fixed offsets from the eye's phase anchor. Behavior
// spec: docs/spec/application/mirror-link.md.

import type { RecordedInForce } from "../../../docs/schema/fovea.js";
import { postToMain } from "@orchestrator/main-link";
import { zigzagMetadata } from "./raster-timing";
import type { PhaseFrames, PhaseResult, PictureFault } from "./optical-detector";
import { OpticalLock, phaseSamplingPlan, unknownDrift, type ClockDrift, type LockStatus } from "./optical-lock";
import { captureJsonReplacer } from "@lib/capture-preview";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { dirname, extname, isAbsolute, join } from "node:path";
import { samePsfSelection } from "@lib/decoder-psf";
import { writeFramePng } from "@orchestrator/frame-png";
import { createCheckerCollections } from "./checker-collections";
import { createDecoders } from "./decoders";
import { callerOf, type Author, type ServerSession } from "@orchestrator/runtime";
import {
  defineResourceSession,
  type ResourceScope,
} from "@orchestrator/resource-session";
import { loadIntrinsic, type CalibratedTriple } from "@orchestrator/calibration";
import { ownGraph, type OwnedGraph } from "@orchestrator/graph";
import { sizeOf } from "@orchestrator/graph-nodes";
import { chainOf, foveaPipe, MIRROR, mirrorLinkGraph, stripPipe, VERGENCE, widePipe, type EyeReader, type ScanNode, type VergenceParams } from "./graph";
import { modelledVolts, motionNode, type LeaseFault } from "@orchestrator/motion-node";
import { endsPrograms, useMotionLease, type MotionSession } from "@orchestrator/motion-session";
import { MotionStatusError, statusOf, statusView, type MotionStatus, type StatusView } from "@lib/motion-status";
import {
  radians,
  VOLT_TELEMETRY_INTERVAL_MS,
} from "@orchestrator/fovea-pipeline";
import { report } from "@orchestrator/diagnostics";
import { watchStreamFaults } from "@orchestrator/stream-faults";
import type { StreamFaults } from "@lib/orchestrator/stream-faults";
import { same } from "@orchestrator/persist-keys";
import { normalizeDisplayProfile, validGain, ZIGZAG_AMPLITUDE_KEYS } from "./preferences";
import { verticalScanFov } from "./amplitude";
import { scanLimit } from "@lib/scan-limit";
import { clampAutoVergenceTimeout } from "./vergence-timeout";
import { VergenceDeadline } from "./vergence-deadline";
import { createPose, DOF_EPS } from "./pose";
import { createDrawing } from "./drawing";
import { createScanSettings } from "./scan-settings";
import { createRecordContext } from "./record-context";
import { startRefusal, validateTiming } from "./scan-checks";
import {
  appliedScan,
  keepWindows,
  sameTiming,
  nextSlotNs,
  exposedSpan,
  refusalFor,
  scanProgram,
  type AppliedScan,
  type EyeScanPlan,
} from "./scan-program";
import { EXPOSE_LEAD_NS, firstPassNs, fliesOther, flownOf, flownVergence, isRefused, isSilent, NO_OK_PERIODS, pathOf, phaseOf, stepBack, revisionInForce, type EyeRun } from "./eye-run";
import { scanResidual } from "./residual";
import { pushHomography } from "core/Aravis";
import type { ExposureRecord, ScanPhase } from "core/Motion";
import { createRawRecording } from "@orchestrator/raw-recording";
import { captureAccessories } from "@orchestrator/accessories";
import { connectorSaveDirectory } from "@orchestrator/save-directory";
import { ConnectorError } from "@lib/connector/types";
import { createConnectorCommands } from "./connector-commands";
import {
  createCaptureHelper,
  type CaptureHelper,
} from "@orchestrator/capture-helper";
import { captureRecordBusy, captureRecordCommands, openTriple } from "@orchestrator/triple-app";
import { createVisionWorker } from "@orchestrator/vision-worker-host";
import { nodeId } from "@lib/orchestrator/graph-contract";
import { createTriggerOpChain } from "@lib/trigger-sync";
import { deriveFoveaIntrinsics, distanceToVerge } from "@lib/stereo";
import { TRACK } from "@orchestrator/vergence-tracks";
import { seedVergence, type VergenceSeed } from "@lib/vergence/vergence";
import { createMatchGeometry } from "@lib/vergence/match-loop";
import { setMatchScales } from "@orchestrator/match-chain";
import {
  SHIFT_LIMIT_DEG,
  VERGE_MIN_DISTANCE_MM,
  VSHIFT_LIMIT_DEG,
} from "@lib/vergence/tuning";
import type { VergenceResult } from "core/Tracker";
import { hostNowNs } from "@orchestrator/time-align";
import { deg } from "@lib/util/math";
import { errorLine } from "@lib/util/errors";
import { usToNs } from "@lib/util/time";
import type { Point2d, Size } from "core/Geometry";
import { EYES, type Eye } from "@lib/eyes";
import {
  MAX_CHECKER_SAMPLES,
  mirrorLink,
  type ScanMode,
  type EyeDisplayPatch,
  type VergencePlace,
  type DecoderKind,
  type MotionTelemetry,
  type ScanProfile,
  type ScanRefusal,
  type ScanTelemetry,
} from "./contract";
import { SCAN_MODES } from "./scan";
import {
  exposureFeasibility,
  readoutSpacingUs,
  UNKNOWN_LIMITS,
  type TimingLimits,
  type TriggeredTiming,
} from "@lib/camera-timing";
import {
  applyGain,
  intersectRanges,
  restoreGain,
  safeGain,
  snapshotGain,
  type GainSnapshot,
} from "./gain";
import { cameraSettingsRestored, holdTriggeredCameras, recordCameraSettings, type TriggeredHold } from "@orchestrator/camera-settings";

/** Live replan throttle: at most one replan per this, latest geometry wins. */
const REPLACE_INTERVAL_MS = 33;
/** An edit is over this long after its last change: the scan then takes its own turns and windows. */
const SETTLE_MS = 300;
/** A search for a scan's turns shorter than this is not shown. */
const PREPARING_AFTER_MS = 150;

/** Phase reference lead: the first program must reach the controller before
 *  its phase zero. */
const START_LEAD_NS = 30_000_000n;

const gainSettings = ({ gain, gain_auto }: { gain: number; gain_auto?: "Off" | "Once" | "Continuous" }) => ({ gain, gain_auto });


/** Physical saturation limits for the vergence DOF, in radians. */
const SHIFT_LIMIT = radians(SHIFT_LIMIT_DEG);
const VSHIFT_LIMIT = radians(VSHIFT_LIMIT_DEG);
/** `seedVergence`'s parallel-ray guard (spec §seed-space). */
const SEED_PARALLEL_EPS = 1e-9;

export default function mirrorLinkSession(): ServerSession<typeof mirrorLink> & { closeCheckerCollections(): Promise<void> } {
  let closeCheckerCollections!: () => Promise<void>;
  const session = defineResourceSession("mirror-link", mirrorLink, (s) => {
    let triple: CalibratedTriple | null = null;

    /** The activation's stream graph (`./graph`) and what runs in it now. */
    let graph: OwnedGraph | null = null;
    const rectified = new Set<Eye>();
    const readers = new Map<string, EyeReader>();
    let matching = false;
    const declare = () => {
      if (!graph || !triple) return {};
      return graph.apply(mirrorLinkGraph(triple, {
        rectified, readers, scan: scanPipes,
        vergence: matching ? { strip: matchLoop.stripRect(pose.target), scales: matchLoop.scales(), params: { ...vergenceParams(), set: wholeWrite() } } : null,
      }));
    };

    /** The input of the worker `id` on one eye's pipe, held until `closeReader`.
     *  `moved` runs once the pipe's node was replaced. */
    function openReader(id: string, reader: EyeReader, moved: () => void) {
      readers.set(id, reader);
      try {
        const { epoch } = declare()[reader.pipe]!;
        return { epoch, input: graph!.inputsOf(id, () => queueMicrotask(moved))[0]! };
      } catch (e) {
        readers.delete(id);
        throw e;
      }
    }
    function closeReader(id: string): void {
      if (readers.delete(id)) declare();
    }

    const now = () => performance.now();

    let vergenceEngaged = false;
    let motion: MotionSession | null = null;
    const pose = createPose({
      s,
      triple: () => triple,
      motion: () => motion,
      engaged: () => vergenceEngaged,
      looping: () => matching,
      scanning: () => scanActive,
    });
    const { eyeTrim, anglesAt, voltsFor, centerAngles, eyeCenter, projectPx, aim } = pose;
    const calibrated = () => motion?.calibrated ?? false;

    const settings = createScanSettings({ s, publishScanGeometry });
    const { tell, preferences, planFor, setDisplayProfiles, saveDisplay } = settings;

    /** Focal length of each fovea at neutral aim, in its frame's pixels. */
    const foveaFocalPx: Record<Eye, number | null> = { L: null, R: null };

    const drawing = createDrawing({
      s, pose, planFor, pushNominalH,
      triple: () => triple,
      eyes: () => run?.eyes ?? null,
    });
    const { refusals, setRefusal, drawSoon, drawScanGeometry } = drawing;

    /** Republishes the drawn geometry on every input that moves or reshapes
     *  the pattern; while scanning, the same inputs schedule the throttled
     *  replan. */
    function publishScanGeometry(): void {
      settings.takeEdits();
      drawSoon();
      if (!triple) return;
      aim();
      scheduleReplace();
    }

    function setTargetFromPixel(px: Point2d): void {
      eyeTrim.L = { x: 0, y: 0 };
      eyeTrim.R = { x: 0, y: 0 };
      pose.target = px;
      pose.targetAngle = triple?.undistort
        ? triple.undistort.angular([px], false)[0]
        : { x: 0, y: 0 };
      // A steer re-references the loop: the new ray is the new intent.
      if (vergenceEngaged) writeDof({ pan: { x: 0, y: 0 } });
      steerStrip();
      s.telemetry({ target: pose.target, target_angle: pose.targetAngle });
      publishScanGeometry();
    }

    // --- scan lifecycle (spec §lifecycle) ----------------------------------
    // Session-local intent: never persisted, never auto-resumed on re-entry.
    // Each eye streams its own program against one phase reference; its
    // exposures are queued at fixed offsets from the eye's phase anchor.

    let scanActive = false;
    /** A scan is being started about the pose the loop was on. */
    let centring = false;
    /** Invalidates a queued drag-release engagement when intent changes. */
    let targetingEpoch = 0;
    let startsPending = 0;
    /** False from teardown until the next activate. */
    let scanAllowed = false;
    /** `stopScan` commands whose stop op has not run yet. */
    let stopsPending = 0;
    /** Halts so far: what was asked before one does not move the mirrors after it. */
    let halts = 0;
    /** Ends the wait for the planner's turns. */
    let stopWaiting: (() => void) | null = null;

    /** FIFO over camera timing and the scan: a fast toggle must not
     *  interleave an apply with an in-flight restore. */
    const queueScanOp = createTriggerOpChain((e) => console.error("[mirror-link] scan op failed:", e));

    let scanBlocked: StatusView | null = null;
    function publishScanBlocked(status: MotionStatus | null): void {
      scanBlocked = status && statusView(status);
      s.telemetry({ scan_blocked: scanBlocked });
    }

    /** Local mirror of the published `scan` readout (capture metadata reads it). */
    let activeScan: ScanTelemetry | null = null;

    // -- exposure records -----------------------------------------------------
    const exposures = { ok: 0, late: 0, missed: 0, other: 0 };
    let latenessUs = 0;
    let stalled = false;
    let warnedNoOk = false;
    /** When the last edit was applied in full. */
    let settledNs = 0n;
    let readStreamFaults = (): StreamFaults => ({});
    let warnedMismatch = false;
    const lastOkNs: Partial<Record<Eye, bigint>> = {};
    /** The run's first record per eye: an exposure was due by then. */
    const firstRecordNs: Partial<Record<Eye, bigint>> = {};
    const lastRecord: Partial<Record<Eye, object>> = {};

    function resetRunStats(): void {
      exposures.ok = exposures.late = exposures.missed = exposures.other = 0;
      latenessUs = 0;
      stalled = false;
      warnedNoOk = warnedMismatch = false;
      delete lastOkNs.L; delete lastOkNs.R;
      delete firstRecordNs.L; delete firstRecordNs.R;
      delete lastRecord.L; delete lastRecord.R;
    }

    function motionPerf(): MotionTelemetry {
      return {
        running: scanActive && run !== null,
        exposures: { ...exposures },
        lateness_us: latenessUs,
        stalled: scanActive && stalled,
      };
    }

    function publishPerf(): void {
      s.telemetry({ perf: { motion: motionPerf() } });
    }

    function onExposure(record: ExposureRecord): void {
      const side = record.cameras.find((c): c is Eye => c === "L" || c === "R");
      if (!run || !side || record.origin !== "request") return;
      lastRecord[side] = {
        id: record.id, request_id: record.requestId, occurrence: record.occurrence, status: record.status,
        trigger_ns: record.triggerNs?.toString() ?? null, planned_open_us: record.plannedOpenUs.toString(),
        pulse_us: record.pulseUs, calibration_id: record.calibrationId, profile: record.profile,
      };
      if (record.status === "Cancelled") return;
      firstRecordNs[side] ??= hostNowNs();
      const eye = run.eyes[side];
      const current = record.requestId !== null && eye.requests.includes(record.requestId);
      if (current && eye.replacing) {
        eye.replacing = false;
        endSettling();
      }
      if (record.status === "Ok") {
        exposures.ok++;
        lastOkNs[side] = hostNowNs();
        if (current) eye.lastOkTriggerNs = record.triggerNs ?? 0n;
        latenessUs = Number(record.triggerUs - record.plannedOpenUs);
        if (stalled) { stalled = false; publishPerf(); }
      } else if (record.status === "Late") exposures.late++;
      else if (record.status === "Timeout") exposures.missed++;
      else exposures.other++;
    }

    /** An eye that is silent → `stalled` and one warning per run. */
    function watchNoOk(): void {
      if (!scanActive || !run || settlesPending > 0) return;
      const host = hostNowNs();
      const missing = EYES.filter(side => {
        const eye = run!.eyes[side];
        return isSilent(lastOkNs[side] ?? firstRecordNs[side], settledNs, host, eye.applied.periodUs);
      });
      stalled = missing.length > 0;
      if (stalled && !warnedNoOk) {
        warnedNoOk = true;
        const faults = readStreamFaults();
        const silent = missing.filter(side => !faults[side]);
        if (silent.length)
          report("mirror-link", `no fovea exposure confirmed for ${NO_OK_PERIODS} periods on ${silent.join(" and ")} — check trigger/strobe cabling`, "warning");
      }
    }

    // -- scan-specific preview and decoder pipes ----------------------------
    /** `pattern` is what the pipe was built for; `unlink` ends its exposure records. */
    type ScanPipe = { pipeId: string; node: ScanNode; pattern: string; unlink: () => void };
    const scanPipes: Partial<Record<Eye, ScanPipe>> = {};
    let previewPipeRevision = 0;

    /** Declares the eye's scan pipe and feeds it each of the eye's fired exposures. */
    function addScanPipe(t: CalibratedTriple, side: Eye, node: ScanNode, pattern: string): void {
      const pipeId = `${nodeId.convert(t.leases[side].camera.serial)}/${node.kind}/${++previewPipeRevision}`;
      const pipe: ScanPipe = scanPipes[side] = { pipeId, node, pattern, unlink: () => {} };
      try {
        declare();
        pipe.unlink = motion!.lease.linkExposures(side, pipeId);
      } catch (e) {
        dropScanPipe(side);
        throw e;
      }
    }

    function dropScanPipe(side: Eye): void {
      const pipe = scanPipes[side];
      if (!pipe) return;
      delete scanPipes[side];
      try {
        pipe.unlink();
      } finally {
        declare();
      }
    }

    /** The scan view the eye's plan asks for. */
    function wantedScanPipe({ plan: { profile }, applied: { periodUs, windows, batches } }: EyeRun): { node: ScanNode; pattern: string } | null {
      if (profile.scan_mode === "sawtooth" && profile.alternating)
        return { node: { kind: "alternating", params: { periodNs: usToNs(periodUs) } }, pattern: `alternating ${periodUs}` };
      const ambient = profile.zigzag_ambient;
      if (profile.scan_mode !== "zigzag" || (windows.length <= 1 && !ambient)) return null;
      const intervalsNs = windows.map((w, i) => {
        const gap = (windows[(i + 1) % windows.length]!.tOffsetUs - w.tOffsetUs) % periodUs;
        return usToNs(gap > 0 ? gap : gap + periodUs);
      });
      return {
        node: { kind: "raster-stack", params: { intervalsNs, pulseWidthsUs: windows.map(w => w.pulseUs), batches, ambient } },
        pattern: JSON.stringify([periodUs, windows, ambient]),
      };
    }

    /** Move views and decoders off the scan pipes, then retire them. */
    function retireScanPipes(): void {
      for (const side of EYES) stopPhase(side);
      if (!EYES.some(side => scanPipes[side])) return;
      const failures: string[] = [];
      const step = (what: string, fn: () => void): void => {
        try { fn(); } catch (e) { failures.push(`${what}: ${errorLine(e)}`); }
      };
      step("views", () => s.setState("scanPipes", { L: null, R: null }));
      const hadRing = decoders.built;
      if (hadRing) step("ring reader", disposeRingNode);
      for (const side of EYES) step(`${side} scan pipe retire`, () => dropScanPipe(side));
      if (hadRing && scanAllowed) step("ring reader", buildRingNode);
      if (failures.length)
        report("mirror-link", `scan pipe retire incomplete: ${failures.join("; ")}`, "warning");
    }

    /** Build, keep or rebuild each eye's scan pipe for its plan. */
    function syncScanPipes(): void {
      const t = triple;
      if (!t || !run) return;
      const changed: Eye[] = [];
      try {
        for (const side of EYES) {
          const previous = scanPipes[side], wanted = wantedScanPipe(run.eyes[side]);
          if (previous?.pattern === wanted?.pattern) continue;
          if (previous) {
            if (decoderNodes[side]?.pipeId === previous.pipeId) disposeDecoderEye(side);
            dropScanPipe(side);
          }
          if (wanted) {
            if (wanted.node.kind === "alternating" && decoderNodes[side]?.kind === "pixels") disposeDecoderEye(side);
            addScanPipe(t, side, wanted.node, wanted.pattern);
          }
          changed.push(side);
        }
      } catch (e) {
        retireScanPipes();
        throw e;
      }
      if (!changed.length) return;
      s.setState("scanPipes", {
        L: scanPipes.L?.pipeId ?? null,
        R: scanPipes.R?.pipeId ?? null,
      });
      if (scanAllowed && decoderEnabled()) {
        for (const side of changed) {
          const node = decoderNodes[side];
          if (node && node.pipeId !== decoderSource(t, side, node.kind)) disposeDecoderEye(side);
        }
        buildRingNode();
      }
      for (const side of changed) stopPhase(side);
      syncPhaseWorkers();
    }

    // -- camera programming (spec §exposure-windows) -------------------------
    /** The fovea cameras in trigger mode while a scan runs. */
    let cameras: TriggeredHold | null = null;
    const limitsOf = (side: Eye): TimingLimits => cameras?.limits(side) ?? UNKNOWN_LIMITS;

    /** Arms `side` for `pulseUs`; the armed camera's rate limit is the scan's. */
    async function armEye(side: Eye, t: CalibratedTriple, pulseUs: number): Promise<TriggeredTiming> {
      cameras ??= holdTriggeredCameras(t.leases);
      const timing = await cameras.arm(side, pulseUs);
      const max = limitsOf(side).frame_rate_max;
      settings.limitRate(side, Number.isFinite(max) ? max : null);
      return timing;
    }

    async function disarmCameras(): Promise<void> {
      const held = cameras;
      cameras = null;
      const failures = await held?.restore() ?? [];
      if (failures.length)
        report("mirror-link", `camera timing restore incomplete: ${failures.join("; ")}`, "warning");
    }

    // -- the run -------------------------------------------------------------
    let run: { id: number; eyes: Record<Eye, EyeRun> } | null = null;
    let runIds = 0;
    let revisions = 0;
    /** Labels each phase anchor's exposures for the scan pipes. */
    let exposurePrograms = 0;
    /** Optical-lock offset of each eye's phase anchor (ns). */
    const lockOffsetNs: Record<Eye, number> = { L: 0, R: 0 };
    /** Learned by the lock, kept while a scan runs: an edit may replace the lock, not the clocks. */
    const clockDrift: Record<Eye, ClockDrift> = { L: unknownDrift(), R: unknownDrift() };

    function anchorFor(side: Eye, plan: EyeScanPlan, referenceNs: bigint): bigint {
      return referenceNs + BigInt(Math.round(plan.phaseUs * 1000 + lockOffsetNs[side]));
    }

    /** The readout each camera needs from a close to its next open, as the
     *  motion stream holds the eye's exposures to it. */
    function readoutUs(side: Eye): number {
      return readoutSpacingUs(limitsOf(side));
    }

    /** Stream `plan` on `side`: the planner's drawing of it, or the refusal
     *  of a path leaving the mirror's range, which leaves the running program
     *  untouched. */
    async function playEye(side: Eye, plan: EyeScanPlan, center: Point2d, phase: ScanPhase, accepted: ScanProfile | null, keepTurns = false):
        Promise<{ applied: AppliedScan; anchorNs: bigint; refusal: null } | { applied: null; refusal: ScanRefusal }> {
      motion!.lease.setReadout({ L: readoutUs("L"), R: readoutUs("R") });
      try {
        const drawn = await motion!.lease.scan(side, scanProgram(plan, center, keepTurns), phase);
        const timing = side === "L" ? drawn.left : drawn.right;
        if (!timing) throw new Error(`the planner drew no ${side} scan`);
        return { applied: appliedScan(plan, timing, readoutUs(side)), anchorNs: drawn.phaseAnchorNs, refusal: null };
      } catch (e) {
        const error = e as { code?: unknown; message?: unknown };
        if (typeof error.code !== "string") throw e;
        if (error.code === "Superseded") throw new MotionStatusError({ kind: "cancelled" });
        return { applied: null, refusal: { ...refusalFor(error.code, plan.profile, accepted), detail: String(error.message ?? "") } };
      }
    }

    /** Finds the turns of these eyes' scans off this thread, both at once,
     *  until a stop or `signal`: `playEye` then answers at once. */
    async function findTurns(
      eyes: { side: Eye; plan: EyeScanPlan; center: Point2d }[],
      { keepTurns = false, signal }: { keepTurns?: boolean; signal?: AbortSignal } = {},
    ): Promise<void> {
      if (!eyes.length) return;
      const stopped = new Promise<void>(resolve => {
        stopWaiting = resolve;
        signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      const slow = setTimeout(() => s.telemetry({ scan_preparing: true }), PREPARING_AFTER_MS);
      try {
        await Promise.race([stopped,
          Promise.all(eyes.map(({ side, plan, center }) => motion!.lease.prepareScan(side, scanProgram(plan, center, keepTurns))))]);
      } finally {
        stopWaiting = null;
        clearTimeout(slow);
        s.telemetry({ scan_preparing: false });
      }
    }

    /** A stream without programs ends the run. A replan refused after its
     *  shape was accepted leaves the lane on the previous scan, so its
     *  exposures and pipes go back to it. */
    function onFault(fault: LeaseFault): void {
      if (endsPrograms(fault)) {
        stopWaiting?.();
        const kind = fault.source === "actuation" && fault.kind === "halted" ? "halted" : "stopped";
        void queueScanOp(() => abortScanNow(fault.detail, kind));
        return;
      }
      if (fault.source !== "planner" || fault.kind !== "plan") return;
      if (pose.tracked) return; // the `vergence` node takes the step back itself
      if (!run) return;
      const side = fault.lane;
      if (side !== "L" && side !== "R") return;
      const eye = run.eyes[side];
      const previous = eye.previous;
      if (!previous) return;
      eye.previous = null;
      const { plan, center, keptTurns } = eye;
      void queueScanOp(async () => {
        if (!run || run.eyes[side] !== eye) return;
        const back = stepBack(eye, { plan, center, keptTurns }, previous);
        if (!back.refused) return void Object.assign(eye, back);
        setRefusal(side, refusalFor(fault.detail, plan.profile, previous.plan.profile));
        Object.assign(eye, back, { revision: ++revisions });
        exposeEye(side, eye);
        setInForce(side, null, BigInt(inForce[side]?.atSteadyNs ?? hostNowNs()));
        if (settlesPending === 0) restoreInForce(side);
        setSettling(true);
        syncScanPipes();
        publishReadouts();
        publishScanGeometry();
      });
    }

    /** Replace the eye's exposures: one repeating trigger per window at its
     *  offset from the phase anchor, from the next slot that can still be met,
     *  labelled with its window (`slot`) and this anchor (`program`). They
     *  start once the eye is on the scan path, then fire through every later
     *  edit; new ones take over from the ones they replace. */
    function exposeEye(side: Eye, eye: EyeRun): void {
      const replaced = eye.requests;
      const fromNs = hostNowNs() + (replaced.length ? 0n : EXPOSE_LEAD_NS);
      const { windows, periodUs } = eye.applied;
      const periodNs = usToNs(periodUs);
      const program = ++exposurePrograms;
      const opens = windows.map(w => nextSlotNs(eye.anchorNs + usToNs(w.tOffsetUs), periodNs, fromNs));
      eye.requests = windows.map((w, slot) =>
        motion!.lease.expose({
        cameras: [side], pulseUs: w.pulseUs, atNs: opens[slot]!, everyUs: periodUs, throughTransfers: true, replaces: replaced, slot, program,
      }));
      eye.settledAtNs = opens.reduce((a, b) => (b < a ? b : a));
      eye.replacing = replaced.length > 0;
      eye.lastOkTriggerNs = 0n;
    }

    function cancelEye(eye: EyeRun): void {
      for (const id of eye.requests) motion?.lease.cancelExposure(id);
      eye.requests = [];
    }

    async function startScanNow(asked: number, signal?: AbortSignal): Promise<boolean> {
      if (scanActive) return true;
      const t = triple;
      const refusal = startRefusal({
        cameras: () => scanAllowed && !!t && !!motion,
        controller: () => !!motionNode().bound?.connected,
        steerable: () => motion!.steerable(),
        calibrated,
      });
      if (refusal?.status) publishScanBlocked(refusal.status);
      if (refusal || !t || !motion) return false;
      const plans = { L: planFor("L"), R: planFor("R") };
      const { verge, shift } = vergenceFlown();
      tell("verge", verge);
      tell("shift", shift);
      const { stateRevision } = s;
      const cancelled = () => !scanAllowed || triple !== t || halts !== asked || stopsPending > 0 || !!signal?.aborted;
      // A Stop or a cancel sent during the synchronous register writes is
      // received only once the event loop turns.
      const leaveIfCancelled = async () => {
        await yieldTurn();
        if (cancelled()) throw new MotionStatusError({ kind: "cancelled" });
      };
      resetRunStats();
      let streamed = false;
      centring = true;
      if (vergenceEngaged) writeDof(pose.dof);
      try {
        await findTurns(EYES.map(side => ({ side, plan: plans[side], center: eyeCenter(side) })), { signal });
        await leaveIfCancelled();
        const referenceNs = hostNowNs() + START_LEAD_NS;
        const drawn = {} as Record<Eye, { applied: AppliedScan; center: Point2d; anchorNs: bigint }>;
        for (const side of EYES) {
          const plan = plans[side];
          const center = eyeCenter(side);
          const anchorNs = anchorFor(side, plan, referenceNs);
          const played = await playEye(side, plan, center, { phaseAnchorNs: anchorNs }, null);
          setRefusal(side, played.refusal);
          if (played.refusal) throw new MotionStatusError({ kind: "refused", eye: side, fault: played.refusal.fault, detail: played.refusal.detail });
          streamed = true;
          drawn[side] = { applied: played.applied, center, anchorNs };
        }
        const timings = {} as Record<Eye, TriggeredTiming>;
        for (const side of EYES) {
          timings[side] = await armEye(side, t, drawn[side].applied.windows[0]!.pulseUs).catch(e => {
            throw new MotionStatusError({ kind: "exposure", eye: side, detail: errorLine(e) });
          });
          await leaveIfCancelled();
        }
        // The armed cameras' readouts space the windows.
        motion.lease.setReadout({ L: readoutUs("L"), R: readoutUs("R") });
        for (const side of EYES) {
          drawn[side].applied = appliedScan(plans[side], drawn[side].applied.timing, readoutUs(side));
          validateTiming(side, drawn[side].applied, timings[side], limitsOf(side));
        }
        const eyes = {} as Record<Eye, EyeRun>;
        for (const side of EYES) {
          eyes[side] = {
            plan: plans[side], ...drawn[side], referenceNs, keptTurns: false, timing: timings[side], previous: null,
            requests: [], settledAtNs: 0n, replacing: false, lastOkTriggerNs: 0n, refused: null, revision: ++revisions, startedAtNs: referenceNs, stateRevision,
          };
          exposeEye(side, eyes[side]);
        }
        run = { id: ++runIds, eyes };
        scanActive = true;
        pose.tracked = centring = false;
        syncScanPipes();
        for (const side of EYES) {
          await applyEyeGain(side, plans[side].mode);
          await leaveIfCancelled();
        }
        publishScanBlocked(null);
        publishReadouts();
        publishScanGeometry();
        pushRingEnabled();
        publishPerf();
        for (const side of EYES) setInForce(side, stateRevision, run.eyes[side].settledAtNs);
        // An edit made while the start was preparing.
        scheduleReplace();
        return true;
      } catch (e) {
        const current = run;
        run = null;
        scanActive = centring = false;
        syncVergence();
        cancelReplace();
        try {
          if (current) for (const side of EYES) cancelEye(current.eyes[side]);
          if (streamed) {
            pose.tracked = false; // an eye's scan took its lane from the loop
            aim();
          }
          retireScanPipes();
        } finally {
          await disarmCameras();
          activeScan = null;
          s.telemetry({ scan: null, scan_eyes: { L: null, R: null } });
          await applyProfileGainNow("preview");
          if (!cancelled()) publishScanBlocked(statusOf(e));
        }
        return false;
      }
    }

    /** Replan the eyes whose program changed, re-expose the eyes whose
     *  windows changed by more than a controller tick; the scan never stops.
     *  While an edit goes on the eyes fly the turns last found, exposed as
     *  before; once it settles they take their own. */
    async function updateScanNow(editing = true): Promise<void> {
      const t = triple;
      if (!scanActive || !run || !t || !motion || motion.halted) return;
      const current = run, asked = halts, askedRevision = s.stateRevision;
      const next = EYES.map((side) => {
        const plan = planFor(side);
        const center = eyeCenter(side);
        const eye = current.eyes[side];
        const samePath = pathOf(plan, center) === pathOf(eye.plan, eye.center) && (editing || !eye.keptTurns);
        return { side, eye, plan, center, samePath };
      });
      await findTurns(next.filter(n => !n.samePath && !isRefused(n.eye, n.plan, n.center, editing)), { keepTurns: editing });
      if (run !== current || stopsPending > 0 || halts !== asked) return;
      let changed = false;
      for (const { side, eye, plan: searched, center, samePath } of next) {
        const newestRevision = s.stateRevision;
        // The rest of a newer edit flies with the path in hand; its own path
        // is the next replan's.
        const newest = planFor(side);
        const plan = pathOf(newest, eyeCenter(side)) === pathOf(searched, center) ? newest : searched;
        if (isRefused(eye, plan, center, editing)) continue;
        eye.refused = null;
        let { referenceNs, carryPhase } = phaseOf(plan, eye, current.eyes[side === "L" ? "R" : "L"]);
        let anchorNs = anchorFor(side, plan, referenceNs);
        const sameProgram = samePath && !carryPhase && anchorNs === eye.anchorNs;
        let applied = eye.applied;
        if (sameProgram) {
          if (refusals[side]) {
            setRefusal(side, null);
            drawScanGeometry();
          }
          if (same(plan.profile, eye.plan.profile)) continue;
          applied = appliedScan(plan, eye.applied.timing, readoutUs(side));
        } else {
          // The lock may take a refused step back while this plays: the next replan's.
          const offsetNs = anchorFor(side, plan, 0n);
          const played = await playEye(side, plan, center, { phaseAnchorNs: anchorNs, carryPhase }, eye.plan.profile, editing);
          setRefusal(side, played.refusal);
          if (played.refusal) {
            drawScanGeometry();
            continue;
          }
          applied = played.applied;
          anchorNs = played.anchorNs;
          referenceNs = anchorNs - offsetNs;
          eye.previous = flownOf(eye);
        }
        applied = editing && sameTiming(plan, eye.plan) ? { ...applied, windows: eye.applied.windows } : keepWindows(eye.applied, applied);
        const rewindowed = applied.windows !== eye.applied.windows || anchorNs !== eye.anchorNs;
        let timing = eye.timing;
        const { pulseUs } = applied.windows[0]!;
        if (pulseUs !== eye.applied.windows[0]!.pulseUs) {
          try {
            // A TriggerWidth camera exposes for the pulse: only a Timed one is armed for it.
            if (timing.exposure_mode === "Timed") {
              timing = await armEye(side, t, pulseUs);
              motion!.lease.setReadout({ L: readoutUs("L"), R: readoutUs("R") });
              applied = appliedScan(plan, applied.timing, readoutUs(side));
            }
            validateTiming(side, applied, timing, limitsOf(side));
          } catch (e) {
            return abortScanNow(`${side} scan update failed: ${errorLine(e)}`);
          }
          if (run !== current) return;
        }
        Object.assign(eye, {
          plan, applied, center, referenceNs, anchorNs, timing, revision: ++revisions,
          stateRevision: plan === newest ? newestRevision : askedRevision,
          keptTurns: sameProgram ? eye.keptTurns : editing && !!plan.fastest,
        });
        if (rewindowed) exposeEye(side, eye);
        changed = true;
      }
      if (!changed) return;
      try {
        syncScanPipes();
      } catch (e) {
        return abortScanNow(`scan pipe rebuild failed: ${errorLine(e)}`);
      }
      await applyProfileGainNow();
      publishReadouts();
      drawSoon();
    }

    async function stopScanNow(): Promise<void> {
      const current = run;
      run = null;
      scanActive = false;
      syncVergence();
      cancelReplace();
      const t = triple;
      try {
        for (const side of EYES) if (current) cancelEye(current.eyes[side]);
        aim();
        retireScanPipes();
        if (t) await disarmCameras();
      } finally {
        activeScan = null;
        lockOffsetNs.L = lockOffsetNs.R = 0;
        for (const side of EYES) clockDrift[side] = unknownDrift();
        splitReadouts = { L: null, R: null };
        s.telemetry({ scan: null, scan_eyes: splitReadouts });
        for (const [what, fn] of [["ring enable", pushRingEnabled], ["ring readout reset", resetRingTelemetry]] as const)
          try { fn(); } catch (e) { report("mirror-link", `scan stop: ${what} failed: ${errorLine(e)}`, "warning"); }
        try {
          await applyProfileGainNow("preview");
        } finally {
          publishPerf();
          publishScanGeometry();
        }
      }
    }

    async function abortScanNow(reason: string, kind: "stopped" | "halted" = "stopped"): Promise<void> {
      if (!scanActive) return;
      await stopScanNow();
      publishScanBlocked({ kind, detail: reason });
      report("mirror-link", reason, "warning");
    }

    /** Watch for missing exposures. */
    function tickScan(): void {
      if (!run) return;
      watchNoOk();
    }

    let splitReadouts: { L: ScanTelemetry | null; R: ScanTelemetry | null } = { L: null, R: null };

    function publishReadouts(): void {
      if (!run) return;
      const current = run;
      const readout = (side: Eye): ScanTelemetry => {
        const { plan, applied, timing } = current.eyes[side];
        const p = plan.profile;
        const reasons = exposureFeasibility(applied.windows, applied.periodUs, timing, limitsOf(side))
          .map(r => r.detail);
        return {
          mode: plan.mode, hz: plan.hz,
          amp_deg: p.scan_mode === "zigzag" ? p.zigzag_amp_x : p.scan_amp,
          period_us: applied.periodUs,
          ...(p.scan_mode === "zigzag" ? { zigzag: zigzagMetadata(p) } : {}),
          windows: applied.windows.map(w => ({ t_offset_us: w.tOffsetUs, pulse_us: w.pulseUs })),
          batches: applied.batches,
          drawn: { row_us: applied.timing.rowUs, pitch_us: applied.timing.rowUs + applied.timing.turnUs, limit_use: applied.timing.limitUse },
          valid_fraction: applied.validFraction,
          fastest: applied.timing.fastest,
          residual: scanResidual({
            reach: applied.timing.reach, span: exposedSpan(applied), focalPx: foveaFocalPx[side],
            // The planner gives no spread for a repeating scan.
            departures: [{ rad: applied.timing.residualRad, d: applied.timing.residualD }],
          }),
          limited_by: scanLimit(applied.timing),
          exposure_mode: timing.exposure_mode,
          exposure_us: { L: side === "L" ? timing.exposure_us : 0, R: side === "R" ? timing.exposure_us : 0 },
          frame_rate: { L: side === "L" ? timing.frame_rate : 0, R: side === "R" ? timing.frame_rate : 0 },
          mismatch: reasons.length > 0, mismatch_reason: reasons.length ? reasons.join("; ") : null,
        };
      };
      splitReadouts = { L: readout("L"), R: readout("R") };
      activeScan = {
        ...splitReadouts.L!,
        exposure_us: { L: splitReadouts.L!.exposure_us.L, R: splitReadouts.R!.exposure_us.R },
        frame_rate: { L: splitReadouts.L!.frame_rate.L, R: splitReadouts.R!.frame_rate.R },
        mismatch: !!(splitReadouts.L?.mismatch || splitReadouts.R?.mismatch),
        mismatch_reason: [splitReadouts.L?.mismatch_reason, splitReadouts.R?.mismatch_reason].filter((x, i, a) => x && a.indexOf(x) === i).join("; ") || null,
      };
      s.telemetry({ scan: activeScan, scan_eyes: splitReadouts });
      pushRingEnabled();
      if (activeScan.mismatch && !warnedMismatch) {
        warnedMismatch = true;
        report("mirror-link", `the cameras cannot take the exposure windows as asked: ${activeScan.mismatch_reason}`, "warning");
      }
      if (!activeScan.mismatch) warnedMismatch = false;
    }

    // -- snake optical lock (spec §optical-lock) -------------------------------
    // The lock moves only the eye's phase anchor: the mirror path and its
    // exposures shift together. A sample counts once every exposure taken at
    // the previous offset has drained.

    const phaseWorkers: Partial<Record<Eye, { dispose(): void; edited(): void }>> = {};
    const phaseFeedback: typeof mirrorLink.telemetry.snake_feedback = { L: null, R: null };

    function stopPhase(side: Eye): void {
      const worker = phaseWorkers[side];
      delete phaseWorkers[side];
      worker?.dispose();
      if (phaseFeedback[side]) {
        phaseFeedback[side] = null;
        s.telemetry({ snake_feedback: { ...phaseFeedback } });
      }
    }

    function syncPhaseWorkers(): void {
      for (const side of EYES) {
        const eye = run?.eyes[side];
        if (!triple || !eye || !s.state.snake_lock[side] || eye.plan.mode !== "zigzag") {
          stopPhase(side);
          continue;
        }
        if (phaseWorkers[side]) continue;
        const params = phaseSamplingPlan(eye.applied);
        const loop = new OpticalLock(eye.plan.profile.zigzag_row_duration_us + eye.plan.profile.zigzag_row_blank_us, clockDrift[side]);
        let { revision } = eye, editedNs = 0n;
        let seen: PhaseFrames = { frames: 0, lit: 0, spacingMs: null, matched: null, dropped: 0, restarts: 0 };
        const publish = (status: LockStatus, misaligned: number | null = null, fault: PictureFault | null = null) => {
          phaseFeedback[side] = { status, misaligned, fault, ...seen, offsetUs: lockOffsetNs[side] / 1000 };
          s.telemetry({ snake_feedback: { ...phaseFeedback } });
        };
        if (!params) { publish("Check timing"); continue; }
        const source = params.stacked ? scanPipes[side]?.pipeId : nodeId.convert(triple.leases[side].camera.serial);
        if (!source) { publish("Unavailable"); continue; }
        const id = `snake-phase/${side}`;
        try {
          const { input } = openReader(id, { kind: "snake-phase", eye: side, pipe: source }, () => {
            stopPhase(side);
            syncPhaseWorkers();
          });
          const handle = {
            dispose() {
              try { worker.terminate(); } finally { closeReader(id); }
            },
            edited() {
              editedNs = hostNowNs();
              loop.restart();
              publish(loop.state);
            },
          };
          const current = () => phaseWorkers[side] === handle && run?.eyes[side] === eye;
          let stepping = false;
          /** The first frame whose whole pass was exposed at the offset flown and since the last edit. */
          const freshNs = () => firstPassNs(eye, editedNs, settledNs);
          const worker = createVisionWorker({ pipes: [input], params, meterName: id }, result => {
            if (!current()) return;
            const { misaligned, fault = null, deviceTimestamp, ...frames } = result.values as PhaseResult;
            seen = frames;
            // A step replays the program flown: an edit on its way would be undone.
            const due = misaligned !== undefined && !stepping && settlesPending === 0 && BigInt(Math.round(deviceTimestamp)) >= freshNs();
            if (!due) {
              const last = phaseFeedback[side];
              publish(last?.status ?? loop.state, last?.misaligned, last?.fault);
              return;
            }
            if (revision !== eye.revision) {
              loop.restart();
              revision = eye.revision;
            }
            const delta = loop.observe(misaligned);
            if (delta) {
              lockOffsetNs[side] += delta;
              const anchorNs = anchorFor(side, eye.plan, eye.referenceNs);
              stepping = true;
              void playEye(side, eye.plan, eye.center, { phaseAnchorNs: anchorNs }, eye.plan.profile).then((played) => {
                if (!current()) return;
                if (played.refusal) {
                  lockOffsetNs[side] -= delta;
                  stopPhase(side);
                  publish("Refused");
                  return;
                }
                eye.anchorNs = anchorNs;
                exposeEye(side, eye);
                stepping = false;
                publish(loop.state, misaligned, fault);
              }, (e) => {
                lockOffsetNs[side] -= delta;
                stopPhase(side);
                publish("Refused");
                report("mirror-link", side + " phase replan: " + errorLine(e), "warning");
              });
              return;
            }
            publish(loop.state, misaligned, fault);
          });
          phaseWorkers[side] = handle;
          publish("Searching");
        } catch (e) {
          if (phaseWorkers[side]) stopPhase(side);
          else closeReader(id);
          publish("Unavailable");
          report("mirror-link", side + " phase detector: " + errorLine(e), "warning");
        }
      }
    }

    // Coalesce live geometry changes at 30 Hz; latest wins.
    let replaceTimer: ReturnType<typeof setTimeout> | null = null;
    let replaceQueued = false;
    let lastReplaceAt = -Infinity;
    let settleTimer: ReturnType<typeof setTimeout> | null = null;
    let settling = false;
    /** Settles waiting for their timer or their turn on the chain. */
    let settlesPending = 0;

    function setSettling(value: boolean): void {
      if (settling === value) return;
      settling = value;
      s.telemetry({ scan_settling: value });
    }

    /** Settled once no settle is pending and no replaced exposure can still arrive. */
    function endSettling(): void {
      if (settlesPending === 0 && !EYES.some(side => run?.eyes[side].replacing)) setSettling(false);
    }

    /** Whether an eye flies something other than its profile and center ask for. */
    const eyeEdited = (side: Eye) => {
      if (!run) return false;
      return fliesOther(run.eyes[side], planFor(side), eyeCenter(side));
    };
    const edited = () => EYES.some(eyeEdited);

    /** What each eye flies, as a recording holds it. */
    const inForce: Record<Eye, RecordedInForce | null> = { L: null, R: null };
    let tellInForce: (record: RecordedInForce) => void = () => {};
    function setInForce(eye: Eye, revision: number | null, fromNs: bigint): void {
      if (inForce[eye]?.inForce === revision) return;
      tellInForce(inForce[eye] = { inForce: revision, eye, atSteadyNs: fromNs.toString() });
    }

    /** After an edit: the settings asked for, or those last flown when the planner refused them. */
    function restoreInForce(side: Eye): void {
      if (!run || inForce[side]?.inForce !== null) return;
      const eye = run.eyes[side];
      const revision = revisionInForce({ edited: eyeEdited(side), refused: refusals[side] !== null, flown: eye.stateRevision, asked: s.stateRevision });
      if (revision !== null) setInForce(side, revision, firstPassNs(eye, settledNs));
    }

    function scheduleReplace(): void {
      if (!scanActive) return;
      for (const side of EYES) if (eyeEdited(side)) {
        phaseWorkers[side]?.edited();
        setInForce(side, null, hostNowNs());
      }
      // Reverting a refused edit asks for what already flies: the settle clears the refusal.
      if (edited() || EYES.some(side => refusals[side])) setSettling(true);
      if (settleTimer) clearTimeout(settleTimer);
      else settlesPending++;
      settleTimer = setTimeout(() => {
        settleTimer = null;
        void queueScanOp(async () => {
          try { await updateScanNow(false); }
          finally {
            settlesPending--;
            settledNs = hostNowNs();
            if (settlesPending === 0) for (const side of EYES) restoreInForce(side);
            endSettling();
          }
        });
      }, SETTLE_MS);
      if (replaceTimer || replaceQueued) return;
      const wait = Math.max(0, lastReplaceAt + REPLACE_INTERVAL_MS - now());
      replaceTimer = setTimeout(() => {
        replaceTimer = null;
        replaceQueued = true;
        lastReplaceAt = now();
        void queueScanOp(async () => {
          replaceQueued = false;
          await updateScanNow();
        });
      }, wait);
    }

    function cancelReplace(): void {
      for (const timer of [replaceTimer, settleTimer]) if (timer) clearTimeout(timer);
      if (settleTimer) settlesPending--;
      replaceTimer = settleTimer = null;
      replaceQueued = false;
      for (const side of EYES) {
        if (inForce[side]) setInForce(side, null, hostNowNs());
        inForce[side] = null;
      }
      setSettling(false);
    }

    // --- gain profiles -----------------------------------------------------
    let gainAllowed = false;
    const gainSnapshots: Partial<Record<Eye, GainSnapshot>> = {};
    let gainRange = { min: 0, max: 0 };
    const eyeGainRanges = { L: { min: 0, max: 0 }, R: { min: 0, max: 0 } };
    const cameraIntrinsics: Record<Eye, unknown> = { L: null, R: null };
    type GainContext = "preview" | ScanMode;
    const gainContext = (): GainContext => scanActive ? run?.eyes.L.plan.mode ?? "preview" : "preview";
    const gainFor = (context: GainContext, side: Eye): number | null => {
      const profile = s.state.display_profiles[side];
      return context === "preview" ? profile.preview_gain : profile.scan_gains[context];
    };

    function patchDisplay(side: Eye, patch: EyeDisplayPatch, by: Author, linked?: boolean): void {
      const { rectifyChanged, gainsChanged } = settings.editDisplay(side, patch, by, linked);
      if (rectifyChanged) void queueScanOp(async () => {
        const failure = syncRectify();
        if (failure !== null) await abortScanNow(`scan pipe rebuild failed: ${errorLine(failure)}`);
      });
      if (!gainsChanged || gainQueued) return;
      gainQueued = true;
      void queueScanOp(async () => {
        gainQueued = false;
        await applyProfileGainNow();
      });
    }

    /** A queued gain write takes the newest gain when its turn comes. */
    let gainQueued = false;
    const writtenGains: Partial<Record<Eye, number>> = {};

    async function applyEyeGain(side: Eye, context: GainContext): Promise<void> {
      const lease = triple?.leases[side];
      const range = s.state.display_synced ? gainRange : eyeGainRanges[side];
      const value = gainFor(context, side);
      if (!lease || !gainAllowed || !validGain(value) || range.min === range.max) return;
      const want = Math.min(Math.max(value, range.min), range.max);
      if (want !== value) {
        const before = s.state.display_profiles;
        const bounded = normalizeDisplayProfile(context === "preview" ? { preview_gain: want }
          : { scan_gains: { [context]: want } }, before[side]);
        setDisplayProfiles(s.state.display_synced ? { L: bounded, R: structuredClone(bounded) } : { ...before, [side]: bounded });
        saveDisplay();
      }
      if (writtenGains[side] !== want) await lease.reconfigure(() => {
        phaseWorkers[side]?.edited();
        if (!gainSnapshots[side]) gainSnapshots[side] = snapshotGain(lease.camera);
        recordCameraSettings(lease.camera.serial, gainSettings(gainSnapshots[side]!));
        try { applyGain(lease.camera, want); }
        // A picture exposed during the write may show either gain.
        finally { phaseWorkers[side]?.edited(); }
        writtenGains[side] = want;
      });
      if (side === "L") tell("gain", want);
    }

    /** Runs on the timing queue so gain changes cannot interleave with
     * camera arming or with restoring the preview profile. */
    async function applyProfileGainNow(context: GainContext = gainContext()): Promise<void> {
      for (const side of EYES) {
        const applied = context === "preview" ? context : run?.eyes[side].plan.mode ?? context;
        try {
          await applyEyeGain(side, applied);
        } catch (e) {
          report("mirror-link", `${side} gain override failed: ${errorLine(e)}`, "warning");
        }
      }
    }

    /** Restore both eyes' pre-session gain, best-effort (the lease may be
     *  releasing). Runs AFTER the exposure restore. */
    async function restoreGainNow(): Promise<void> {
      const t = triple;
      for (const side of EYES) {
        const snap = gainSnapshots[side];
        delete writtenGains[side];
        if (!snap) continue;
        if (t)
          try {
            await t.leases[side].reconfigure(() => {
              restoreGain(t.leases[side].camera, snap);
              cameraSettingsRestored(t.leases[side].camera.serial, ["gain", "gain_auto"]);
            });
          } catch {
            // best-effort — the lease may already be releasing
          }
        delete gainSnapshots[side];
      }
    }

    // --- chip decoders (spec §reader) ----------------------------------------

    const checkerCollections = createCheckerCollections(progress =>
      s.telemetry({ checker_collecting: progress }));
    closeCheckerCollections = checkerCollections.close;
    const decoders = createDecoders({
      s, checkerCollections, openReader, closeReader,
      triple: () => triple,
      run: () => run,
      scanActive: () => scanActive,
      scanReadout: side => splitReadouts[side],
      alternating: side => scanPipes[side]?.node.kind === "alternating",
      isRectified: side => rectified.has(side),
      source: decoderSource,
    });
    const {
      decoderNodes, inspectionIds, inspections, psfFocus,
      decoderKind, decoderEnabled, pushRingEnabled,
      syncDecoderNode, resetRingTelemetry, disposeDecoderEye, buildRingNode, disposeRingNode,
    } = decoders;

    // --- rectification (spec §views) ----------------------------------------
    // One homography undistort pipe per eye, warped with the mirrors' NOMINAL
    // pose — the scan center, no scan offset — and re-pushed whenever that pose
    // moves. The brick's ParamRing holds the newest sample for every later
    // frame, so there is no feeder.

    /** The H last pushed per eye — an input that leaves the center pose
     *  where it was (a pattern-shape edit) pushes nothing. */
    const pushedH: Partial<Record<Eye, Float64Array>> = {};
    /** Rectify pipes may be built: from the lease until teardown begins. */
    let rectifyAllowed = false;

    /** The fovea pipe the scan pipes and the ring reader chain on: the
     *  rectify pipe while it exists, else the raw convert pipe. */
    function decoderSource(t: CalibratedTriple, side: Eye, kind: DecoderKind): string {
      // The signed reader needs both exposures, including saturation. The original
      // algorithm still consumes the centered difference shared with the preview.
      return (kind === "pixels" && s.state.decoder_eyes[side].algorithm === "original"
        && scanPipes[side]?.node.kind === "alternating" ? scanPipes[side]!.pipeId : undefined)
        ?? foveaSource(t, side);
    }

    function foveaSource(t: CalibratedTriple, side: Eye): string {
      return foveaPipe(t, rectified, side);
    }

    /** Push the nominal H — `A2H[side]` of the center pose, the matrices
     *  `center_pose` records — to each rectify pipe whose H moved; a no-op
     *  without them. */
    function pushNominalH(): void {
      const t = triple;
      if (!t || !rectified.size) return;
      const a = centerAngles();
      const at = hostNowNs();
      for (const side of EYES) {
        if (!rectified.has(side)) continue;
        const H = (side === "L"
          ? t.conv.A2H.L(a.l)
          : t.conv.A2H.R(a.r)) as unknown as Float64Array;
        const prev = pushedH[side];
        if (
          prev &&
          prev.length === H.length &&
          prev.every((v, i) => v === H[i])
        )
          continue;
        pushHomography(foveaPipe(t, rectified, side), at, H);
        pushedH[side] = Float64Array.from(H);
      }
    }

    /** Take the fovea consumers (ring reader, scan pipes) off the fovea
     *  pipes, run `swap`, then — outside the teardown drain — re-attach them
     *  to whatever the fovea pipes now are. Returns the scan-pipe rebuild's
     *  failure (null when none). */
    function rebindFoveaConsumers(swap: () => void): unknown {
      const hadRing = decoders.built;
      const hadScanPipes = EYES.some(side => scanPipes[side]);
      if (hadRing) disposeRingNode();
      if (hadScanPipes) retireScanPipes();
      swap();
      let failure: unknown = null;
      if (hadScanPipes && triple && scanAllowed)
        try {
          syncScanPipes();
        } catch (e) {
          failure = e;
        }
      if (hadRing && scanAllowed) buildRingNode();
      return failure;
    }

    function publishRectifyPipes(): void {
      const pipe = (side: Eye) => (triple && rectified.has(side) ? foveaPipe(triple, rectified, side) : null);
      s.setState("rectifyPipes", { L: pipe("L"), R: pipe("R") });
    }

    /** Runs the rectify nodes the display profiles ask for and moves the
     *  consumers onto the fovea pipes that then exist; the views fall back
     *  before a node goes. Returns the scan-pipe rebuild's failure. */
    function syncRectify(): unknown {
      if (!triple?.undistort || !rectifyAllowed) return null;
      const wanted = new Set(EYES.filter(side => s.state.display_profiles[side].rectify));
      const changed = EYES.filter(side => wanted.has(side) !== rectified.has(side));
      if (!changed.length) return null;
      const before = [...rectified];
      return rebindFoveaConsumers(() => {
        for (const side of changed) {
          delete pushedH[side];
          if (!wanted.has(side)) rectified.delete(side);
        }
        publishRectifyPipes();
        try {
          declare();
          for (const side of wanted) rectified.add(side);
          declare();
        } catch (e) {
          // The refused change left the graph as it was: only the plan goes back.
          for (const side of wanted) if (!before.includes(side)) rectified.delete(side);
          report("mirror-link", `rectification unavailable: ${errorLine(e)}`, "warning");
        }
        pushNominalH();
        publishRectifyPipes();
      });
    }

    let captureHelper: CaptureHelper | null = null;
    const { checkerCollectionSource, freezeInspection, captureSnapshot } = createRecordContext({
      s, pose, decoders, settings, gainFor,
      vergenceFlown: () => vergenceFlown(),
      triple: () => triple,
      run: () => run,
      scanActive: () => scanActive,
      scanAllowed: () => scanAllowed,
      readouts: () => ({ scan: activeScan, eyes: splitReadouts }),
      lock: side => ({ offsetNs: lockOffsetNs[side], feedback: phaseFeedback[side] }),
      lastRecord: side => lastRecord[side],
      intrinsic: side => cameraIntrinsics[side],
      isRectified: side => rectified.has(side),
      warp: side => pushedH[side],
    });

    // --- auto vergence (spec §targeting) ------------------------------------
    // Disparity Scope's nodes (spec disparity-scope §topology, §match-join,
    // §control-law) with this app's targeting: the `vergence` node steers both eyes
    // through their tracks while the mirrors idle, and holds during a scan, whose
    // centre is the pose it holds. Session-local intent, like the scan: the nodes
    // exist only while engaged.

    let vergenceNode: { dispose(): void } | null = null;
    let vergenceStatus = "off";
    const NOT_FOLLOWING = "hold: mirrors not following";
    let vergenceOwner: "manual" | "automatic" | null = null;
    const vergenceDeadline = new VergenceDeadline(
      () => clampAutoVergenceTimeout(s.state.auto_vergence_timeout_s) * 1000,
      (due) => {
        // Freeze control immediately even if a camera operation holds the FIFO.
        // Normal stop then flushes the held pose and retires workers/pipes.
        syncVergence();
        void queueScanOp(async () => {
          if (due() && vergenceOwner === "automatic") stopVergenceNow();
        });
      },
    );

    /** Manual intent supersedes a deadline, including an already queued expiry. */
    function requestManualVergence(): void {
      targetingEpoch++;
      vergenceDeadline.clear();
      if (vergenceEngaged) vergenceOwner = "manual";
    }

    /** Wide/fovea source dims — the loop's crop space + needle base, read once
     *  per activation (spec disparity-scope §needle-geometry). */
    let wide: Size = { width: 0, height: 0 };
    let foveaDims: Size = { width: 0, height: 0 };
    let dofShownAt = -Infinity;
    /** A Verge/Shift slider is under the pointer: what the loop finds is not shown meanwhile. */
    let dofHeld = false;
    /** What that pointer set, given to the loop again when it lets go. */
    let dragged: Partial<VergenceSeed> = {};
    function vergeLimit(): number {
      return distanceToVerge(VERGE_MIN_DISTANCE_MM, s.state.baseline);
    }

    const matchLoop = createMatchGeometry({
      geometry: () => ({ wide, fovea: foveaDims, magnification: triple?.magnification ?? null,
        zoomOverride: triple?.zoomOverride ?? null, knob: 0 }),
      tuning: () => s.state.tuning,
    });

    /** The last write, which the node takes once per `n`. */
    let write: NonNullable<VergenceParams["set"]> = { n: 0 };
    let sentParams = "";
    /** When a pair last found the mirrors elsewhere. */
    let notFollowingAt = -Infinity;

    const superseded = () => vergenceOwner === "automatic" && (vergenceDeadline.expired || startsPending > 0);

    function vergenceParams(): VergenceParams {
      const { undistort } = triple!, { pan, depth, v_shift, min_score } = s.state.tuning;
      return {
        scale: matchLoop.stripScale,
        lens: { focal: { ...undistort!.focal }, center: { ...undistort!.center } },
        baselineMm: s.state.baseline,
        share: { pan, verge: depth, v_shift },
        limits: { pan: SHIFT_LIMIT, verge: vergeLimit(), v_shift: VSHIFT_LIMIT },
        minScore: min_score,
        // A scan's needle is a ring, not the dot it is matched against.
        hold: scanActive || centring || superseded(),
        set: write,
        turn: { L: { ...eyeTrim.L }, R: { ...eyeTrim.R } },
      };
    }

    /** Tells the node what changed. */
    function syncVergence(): void {
      if (!matching || !graph || !triple) return;
      const params = vergenceParams(), next = JSON.stringify(params);
      if (next === sentParams) return;
      sentParams = next;
      graph.setParams<"vergence">(VERGENCE, params);
    }

    const wholeWrite = (): VergenceParams["set"] =>
      ({ n: write.n, point: pose.target, dof: { panX: pose.dof.pan.x, panY: pose.dof.pan.y, verge: pose.dof.verge, v_shift: pose.dof.v_shift } });

    /** Puts the node on the current target and what `change` names at once. */
    function writeDof({ pan, ...change }: Partial<VergenceSeed>): void {
      pose.dof = { ...pose.dof, ...(pan && { pan }), ...change };
      write = { n: write.n + 1, point: pose.target, dof: { ...(pan && { panX: pan.x, panY: pan.y }), ...change } };
      syncVergence();
    }

    function publishVergenceStatus(): void {
      s.telemetry({ vergence_status: vergenceStatus });
    }

    /** Once a pointer lets go of the sliders the loop goes on from where it put them. */
    function holdDof(held: boolean): void {
      dofHeld = held;
      if (!held && vergenceEngaged) {
        if (Object.keys(dragged).length) writeDof(dragged);
        showDof();
      }
      dragged = {};
    }

    /** A Verge or Shift from a caller, for the running loop. */
    function handDof(change: Partial<VergenceSeed>): void {
      if (dofHeld) dragged = { ...dragged, ...change };
      writeDof(change);
      showDof();
    }

    const reachedDof = () => ({ verge: pose.dof.verge, shift: deg(pose.dof.v_shift) });
    const vergenceFlown = () => flownVergence({ engaged: vergenceEngaged, set: { verge: s.state.verge, shift: s.state.shift }, reached: reachedDof() });

    const DOF_SHOWN_INTERVAL_MS = 100;
    function showDof(): void {
      dofShownAt = now();
      s.telemetry({ vergence_dof: reachedDof() });
    }

    function steerStrip(): void {
      if (matching && graph && triple) graph.setParams<"fovea">(stripPipe(triple), { rect: matchLoop.stripRect(pose.target) });
    }

    function retuneScalers(): void {
      if (matching && graph && triple) setMatchScales(graph, chainOf(triple), triple, matchLoop.scales());
      syncVergence();
    }

    // --- what the nodes show --------------------------------------------------

    let vergenceRepeating = false, shownPairs = 0;
    function onVergence(r: VergenceResult): void {
      if (!vergenceEngaged || superseded()) return;
      if (r.verdict === "not following") notFollowingAt = now();
      vergenceStatus = scanActive || centring ? "paused: scanning"
        : motion?.halted || now() - notFollowingAt < DOF_SHOWN_INTERVAL_MS ? NOT_FOLLOWING
        : r.verdict === "stale" ? "hold: match stale"
        : r.verdict === "low score" ? "hold: match low score"
        : r.verdict === "ambiguous" ? "hold: match ambiguous"
        : (r.verdict === "stepped" || r.verdict === "confirming") && !r.settled ? "hunting"
        : "tracking";
      // Shown before the last write, the pose is not the node's any more.
      if (r.set === write.n && !scanActive && !centring) {
        pose.dof = { pan: { x: r.dof.panX, y: r.dof.panY }, verge: r.dof.verge, v_shift: r.dof.v_shift };
        if (!dofHeld && now() - dofShownAt >= DOF_SHOWN_INTERVAL_MS) {
          showDof();
          publishScanGeometry();
        }
      }
      if (r.pairs !== shownPairs) {
        shownPairs = r.pairs;
        const chosen = (eye: Eye): VergencePlace | null => {
          const { place } = r.eyes[eye];
          return place && { x: r.target.x + place.x, y: r.target.y + place.y, score: r.scores[eye] };
        };
        s.telemetry({ vergence_places: { L: chosen("L"), R: chosen("R") } });
      }
      if (r.repeating !== vergenceRepeating) s.telemetry({ vergence_repeating: vergenceRepeating = r.repeating });
      publishVergenceStatus();
    }

    /** The loop starts from the CURRENT commanded pose — ANGLES, never a
     *  volts round-trip (spec disparity-scope §seed-space). */
    function seedVergenceFromPose(): void {
      if (!triple || !triple.undistort) return;
      // The manual eye trims remain in anglesAt; do not seed them twice.
      const A = anglesAt({ x: 0, y: 0 }, false);
      const seed = seedVergence(
        A.l,
        A.r,
        pose.targetAngle,
        s.state.baseline,
        SEED_PARALLEL_EPS,
      );
      writeDof(seed);
    }

    /** Local mirror of the published refusal — the runtime hands no telemetry
     *  back, and the `startVergence` command reports the reason it just set. */
    let vergenceBlocked: StatusView | null = null;
    function publishVergenceBlocked(status: MotionStatus | null): void {
      vergenceBlocked = status && statusView(status);
      s.telemetry({ vergence_blocked: vergenceBlocked });
    }

    function startVergenceNow(
      owner: "manual" | "automatic" = "manual",
    ): boolean {
      const t = triple;
      if (vergenceEngaged) {
        if (owner === "manual") {
          vergenceDeadline.clear();
          vergenceOwner = "manual";
        }
        return true;
      }
      if (!t) {
        publishVergenceBlocked({ kind: "noCameras" });
        return false;
      }
      if (!t.undistort) {
        publishVergenceBlocked({ kind: "uncalibrated", detail: "wide undistort" });
        return false;
      }
      if (!wide.width) {
        publishVergenceBlocked({ kind: "noFrame", detail: "wide" });
        return false;
      }
      const taps: (() => void)[] = [];
      const node = {
        dispose() {
          for (const release of taps) release();
          for (const side of EYES) motion?.lease.dropTrack(TRACK[side]);
          pose.tracked = matching = false;
          declare();
        },
      };
      vergenceNode = node;
      try {
        // Seed BEFORE engaging: `heldDof` still reads the sliders here, so the
        // reconstruction reproduces exactly the pose the mirrors hold.
        seedVergenceFromPose();

        matching = true;
        declare();
        taps.push(graph!.tap<VergenceResult>(VERGENCE, "control", onVergence));
        linkTracks();
      } catch (e) {
        vergenceNode = null;
        node.dispose();
        throw e;
      }
      vergenceEngaged = true;
      showDof();
      dofShownAt = -Infinity; // the first pair shows at once
      vergenceOwner = owner;
      notFollowingAt = -Infinity;
      vergenceStatus = scanActive ? "paused: scanning" : "hunting";
      s.setState("auto_vergence", true);
      publishVergenceBlocked(null);
      publishVergenceStatus();
      aim();
      return true;
    }

    /** Each eye's `mirror-out` feeds its track. */
    function linkTracks(): void {
      if (matching && motion) for (const side of EYES) motion.lease.attachTrackSource(TRACK[side], MIRROR[side]);
    }

    function stopVergenceNow(): void {
      vergenceDeadline.clear();
      vergenceOwner = null;
      if (!vergenceEngaged && !vergenceNode) return;
      // FLUSH before disengaging: `heldDof` falls back to the sliders, which
      // must already carry the loop's values or the pose would jump. `pan` has
      // no slider — it folds into the target ray, which IS where the foveas are
      // now aimed (the same collective apply the old servo did).
      if (vergenceEngaged && triple?.undistort) {
        const { verge, shift } = reachedDof();
        s.setState("verge", verge);
        s.setState("shift", shift);
        pose.targetAngle = {
          x: pose.targetAngle.x + pose.dof.pan.x,
          y: pose.targetAngle.y + pose.dof.pan.y,
        };
        pose.target = triple.conv.A2P.C(pose.targetAngle, false);
        s.telemetry({ target: pose.target, target_angle: pose.targetAngle });
      }
      // The lanes take the pose themselves before their tracks go.
      vergenceEngaged = matching = false;
      aim();
      const node = vergenceNode;
      vergenceNode = null;
      node?.dispose();
      vergenceStatus = "off";
      s.setState("auto_vergence", false);
      publishVergenceBlocked(null);
      publishVergenceStatus();
      s.telemetry({ vergence_dof: null, vergence_places: { L: null, R: null } });
      publishScanGeometry();
    }

    // --- recording (spec §recording) ---------------------------------------

    const recording = createRawRecording({
      connectors: () => s.connectors,
      settings: (tell) => {
        const unfollow = s.followState(tell);
        for (const side of EYES) if (inForce[side]) tell(inForce[side]);
        tellInForce = tell;
        return () => { unfollow(); tellInForce = () => {}; };
      },
      id: "recorder/mirror-link",
      streams: () =>
        triple
          ? {
              "left-fovea": triple.leases.L.camera,
              center: triple.leases.C.camera,
              "right-fovea": triple.leases.R.camera,
            }
          : null,
      finished: (foveaPath) =>
        postToMain({ type: "recording:finished", path: foveaPath }),
      telemetry: (patch) => s.telemetry(patch),
    });

    const nextConnectorCapture = connectorSaveDirectory("mirror-link");
    const connectorCommands = createConnectorCommands({
      config: () => structuredClone({ linked: s.state.scan_synced, L: s.state.scan_profiles.L, R: s.state.scan_profiles.R }),
      apply({ linked, L, R }, by) {
        settings.setScanLinked(linked, "L", by);
        settings.editScanProfiles({ L, R }, by);
      },
      scanning: () => scanActive && !!run,
      settling: () => settling,
      refusal: () => EYES.flatMap(side => refusals[side] ? [`${side}: ${refusals[side].detail ?? refusals[side].fault}`] : []).join("; ") || null,
      revision: () => EYES.map(side => run?.eyes[side].revision).join("/"),
      exposedAtNs: side => run?.eyes[side].lastOkTriggerNs ?? 0n,
      timing: () => splitReadouts,
      async shoot(options) {
        if (!captureHelper) throw new Error("Capture not ready");
        return captureHelper.saveShot(await nextConnectorCapture(), options);
      },
    });

    async function activateSession(scope: ResourceScope): Promise<void> {
      await settings.load();
      if (scope.cancelled) return;
      const monitor = s.progressMonitor([
        { id: "lease", label: "Leasing cameras" },
        { id: "pipes", label: "Building undistort pipes" },
        { id: "recording", label: "Preparing recording" },
        { id: "controller", label: "Wiring controller" },
      ]);

      monitor.start("lease");
      const t = await openTriple(scope, s); // drains LAST
      if (!t) return; // frozen at "Leasing cameras" (contention/fail)
      triple = t;
      graph = ownGraph(scope, "mirror-link");
      scope.defer(() => {
        triple = graph = null;
      });
      // Active intrinsic records describe their calibrated sensor frame; legacy
      // records lack ROI origin/binning, so do not mix in current ROI offsets.
      const intrinsic = await Promise.allSettled(
        EYES.map((side) => loadIntrinsic(t.leases[side].camera)),
      );
      if (scope.cancelled) return;
      settings.reconcileScanProfiles();
      const fov = EYES.map((side, i) => {
        const result = intrinsic[i];
        cameraIntrinsics[side] = result.status === "fulfilled" ? result.value.undistort?.calibration ?? null : null;
        const direct = result.status === "fulfilled" ? result.value.undistort?.fov : undefined;
        // Reuse the calibrated virtual-camera focal at neutral aim where a
        // fovea has extrinsic geometry and no standalone intrinsic model.
        const measured = t.magnification[side];
        const zoom = t.zoomOverride != null && Number.isFinite(t.zoomOverride) && t.zoomOverride > 0
          ? t.zoomOverride : measured;
        let fallback = { x: NaN, y: NaN };
        if (t.undistort && zoom != null && Number.isFinite(zoom) && zoom > 0) {
          try {
            const camera = t.leases[side].camera;
            const size = sizeOf(camera);
            const model = deriveFoveaIntrinsics(t.undistort, { x: 0, y: 0 }, zoom, size);
            foveaFocalPx[side] = model.f.x;
            fallback = {
              x: verticalScanFov(model.f.x, size.width) ?? NaN,
              y: verticalScanFov(model.f.y, size.height) ?? NaN,
            };
          } catch { /* No virtual fovea intrinsics. */ }
        }
        const usable = (v: number | undefined): v is number =>
          typeof v === "number" && Number.isFinite(v) && v > 0 && v <= Math.PI;
        return {
          x: usable(direct?.x) ? direct.x : fallback.x,
          y: usable(direct?.y) ? direct.y : fallback.y,
        };
      });
      settings.takeDefaults(fov);
      gainAllowed = true;
      rectifyAllowed = true;
      scope.defer(() => {
        gainAllowed = false;
        rectifyAllowed = false;
      });
      monitor.done("lease");

      // Gain override (spec §gain): snapshot both eyes, publish the shared
      // range, then SEED `state.gain` from the live camera on a first entry
      // (no write) or re-apply a carried-over value.
      const ZERO_RANGE = { min: 0, max: 0 };
      // A camera with no gain surface records NO snapshot — restore then skips
      // it rather than writing a value we never read.
      for (const side of EYES) {
        const snap = safeGain(() => snapshotGain(t.leases[side].camera), null);
        if (snap) gainSnapshots[side] = snap;
      }
      scope.defer(() => queueScanOp(restoreGainNow));
      for (const side of EYES)
        eyeGainRanges[side] = safeGain(() => t.leases[side].camera.gain_range, ZERO_RANGE);
      gainRange = intersectRanges(eyeGainRanges.L, eyeGainRanges.R);
      s.telemetry({ gain_range: gainRange, eye_gain_ranges: { ...eyeGainRanges } });
      const seeds = {
        L: safeGain(() => t.leases.L.camera.gain, undefined),
        R: safeGain(() => t.leases.R.camera.gain, undefined),
      };
      const profiles = structuredClone(s.state.display_profiles);
      for (const side of EYES) {
        const seed = seeds[s.state.display_synced ? "L" : side];
        if (!validGain(seed)) continue;
        profiles[side].preview_gain ??= seed;
        for (const mode of SCAN_MODES)
          profiles[side].scan_gains[mode] ??= seed;
      }
      setDisplayProfiles(profiles);
      s.setState("gain", profiles.L.preview_gain);
      // A fresh profile using the current gain need not disable auto gain.
      if (EYES.some(side => validGain(profiles[side].preview_gain) && profiles[side].preview_gain !== seeds[side]))
        await queueScanOp(() => applyProfileGainNow("preview"));
      if (scope.cancelled) return;
      settings.reconcileScanProfiles();
      preferences.save();

      monitor.start("pipes");
      declare();
      readStreamFaults = watchStreamFaults("mirror-link", t.leases, scope, stream_faults => s.telemetry({ stream_faults }));
      // The center without lens distortion is the steering surface (spec §views).
      // The L/R views bind scan ?? rectify ?? raw convert: a frame exposed along a
      // stretch of the scan path has no single mirror pose, so the rectification
      // warps with the NOMINAL (scan center) pose.
      if (t.undistort) {
        s.setState("undistortPipe", widePipe(t));
        scope.defer(() => s.setState("undistortPipe", null));
      }
      syncRectify();
      scope.defer(() => {
        rectified.clear();
        publishRectifyPipes();
      });
      // Ring reader (spec §reader): OPTIONAL, default OFF. Built here only when
      // an eye's decoder is already on; the `decoder_eyes` watch builds/disposes
      // it live. ONE defer, in the same drain position: it stops reading +
      // releases its pipes before the graph and the leases go.
      scope.defer(() => disposeRingNode());
      if (decoderEnabled()) buildRingNode();

      // The vergence loop's crop space (spec §targeting): the wide frame it
      // slices, and the fovea dims the needle scaler's base pairs with a
      // MEASURED magnification (spec disparity-scope §needle-geometry).
      wide = sizeOf(t.leases.C.camera);
      foveaDims = sizeOf(t.leases.L.camera);
      // OPTIONAL, default OFF — the same on-demand shape as the ring reader.
      if (s.state.auto_vergence) startVergenceNow();
      scope.defer(() => stopVergenceNow());
      monitor.done("pipes");

      // spec §capture
      captureHelper = createCaptureHelper({
        connectors: () => s.connectors,
        id: nodeId.win("mirror-link", "capture"),
        graphInputs: { center: widePipe(t) },
        cameras: () => triple && { left: triple.leases.L.camera, right: triple.leases.R.camera },
        snapshot: (reset, indexed) => (triple ? captureSnapshot(reset, indexed) : null),
        recordingActive: () => recording.active,
        png16: () => EYES.some(side => decoderKind(side) === "checker"),
        attachments: signal => checkerCollections.collect(EYES.flatMap(side => {
          const source = checkerCollectionSource(side);
          return source ? [source] : [];
        }), signal),
        telemetry: (patch) => s.telemetry(patch),
      });
      captureHelper.build();

      monitor.start("recording");
      // Awaited drain: an in-flight recording finalizes before the
      // graph and the leases go.
      scope.defer(async () => void (await recording.stop()));
      // An in-flight capture must finish (its raw pipes release) before the
      // recording drain and the lease release.
      scope.defer(async () => {
        const capture = captureHelper;
        captureHelper = null;
        try {
          await capture?.activeCapture;
        } finally {
          try { await capture?.stop(); }
          finally { await checkerCollections.cancelActive(); }
        }
      });
      monitor.done("recording");

      monitor.start("controller");
      scope.defer(() => {
        s.telemetry({ ready: false });
      });
      motion = useMotionLease(scope, {
        owner: "mirror-link", triple: t,
        aim: () => {
          pose.tracked = false;
          aim();
          if (scanActive) scheduleReplace();
        },
        halted: (on) => {
          if (on) pose.tracked = false, halts++;
          syncVergence();
        },
        outputOff: (off) => {
          if (off && !scanActive) publishScanBlocked({ kind: "halted" });
          else if (!off && scanBlocked?.kind === "halted") publishScanBlocked(null);
        },
      });
      scope.defer(() => {
        motion = null;
        pose.tracked = false;
      });
      linkTracks();
      scope.defer(motion.lease.onExposure(onExposure));
      scope.defer(motion.lease.onFault(onFault));
      // Runs first: the scan stops while the lease and the cameras are live (spec §teardown).
      scope.defer(async () => {
        scanAllowed = false;
        stopWaiting?.();
        decoders.psfVisible = false;
        for (const side of EYES) {
          psfFocus[side] = null;
          delete inspections[side];
          inspectionIds[side] = null;
        }
        s.telemetry({ decoder_inspection: { ...inspectionIds } });
        vergenceDeadline.clear();
        gainAllowed = false;
        rectifyAllowed = false;
        await queueScanOp(async () => {
          try {
            stopVergenceNow();
          } catch (e) {
            report("mirror-link", `vergence stop failed on teardown: ${errorLine(e)}`, "warning");
          }
          try {
            await stopScanNow();
          } catch (e) {
            report("mirror-link", `scan stop failed on teardown: ${errorLine(e)}`, "warning");
          } finally {
            await restoreGainNow();
          }
        });
      });

      scanAllowed = true;
      // Telemetry tick: watches for missing exposures.
      const ticker = setInterval(() => {
        tickScan();
        const A = centerAngles();
        const V = voltsFor(A);
        // The scan's centre while it runs, else where the mirrors are.
        const pose = scanActive ? null : motion?.lease.poseAt(hostNowNs());
        const volt = { L: modelledVolts(pose, "L") ?? V.l, R: modelledVolts(pose, "R") ?? V.r };
        s.telemetry({
          volt,
          L_PX: projectPx(t.conv.V2A.L(volt.L)),
          R_PX: projectPx(t.conv.V2A.R(volt.R)),
          perf: { motion: motionPerf() },
        });
      }, VOLT_TELEMETRY_INTERVAL_MS);
      scope.defer(() => clearInterval(ticker));
      if (t.undistort) pose.target = t.conv.A2P.C(pose.targetAngle, false);
      s.telemetry({ target: pose.target, target_angle: pose.targetAngle });
      publishScanGeometry();

      monitor.done("controller");
      s.telemetry({ ready: true });
      monitor.complete();
    }

    return {
      activate: (scope) => activateSession(scope),
      idle() {
        drawing.cancelDraw();
        preferences.flush();
      },
      watch: {
        // Everything that moves or reshapes the commanded pattern republishes
        // the drawn geometry (never per tick — spec §views), which while
        // scanning also replans the changed eyes (spec §actuation). Verge and Shift
        // ARE the loop's DOF: while it runs a write moves the loop.
        verge() {
          const byHand = !vergenceEngaged || Math.abs(s.state.verge - pose.dof.verge) > DOF_EPS;
          if (vergenceEngaged) handDof({ verge: s.state.verge });
          publishScanGeometry();
          if (byHand) motion?.steerable();
        },
        shift() {
          const byHand = !vergenceEngaged || Math.abs(radians(s.state.shift) - pose.dof.v_shift) > DOF_EPS;
          if (vergenceEngaged) handDof({ v_shift: radians(s.state.shift) });
          publishScanGeometry();
          if (byHand) motion?.steerable();
        },
        baseline() {
          syncVergence();
          publishScanGeometry();
        },
        tuning() {
          retuneScalers();
          steerStrip();
        },
        auto_vergence(on) {
          requestManualVergence();
          void queueScanOp(async () => {
            if (on) startVergenceNow();
            else stopVergenceNow();
          });
        },
        auto_vergence_timeout_s(value) {
          const timeout = clampAutoVergenceTimeout(value);
          if (timeout !== value) s.setState("auto_vergence_timeout_s", timeout);
          preferences.save("auto_vergence_timeout_s");
        },
        ...settings.watch,
        snake_lock() {
          void queueScanOp(async () => {
            for (const side of EYES) if (!s.state.snake_lock[side]) stopPhase(side);
            syncPhaseWorkers();
          });
        },
        // Gain rides the SAME FIFO chain as the exposure ops (spec §gain) — a
        // drag must never interleave with an apply/restore on the same lease.
        gain(dB, _key, by) {
          if (!validGain(dB)) return;
          const mode = gainContext();
          patchDisplay("L", mode === "preview"
            ? { preview_gain: dB }
            : { scan_gains: { ...s.state.display_profiles.L.scan_gains, [mode]: dB } }, by);
        },
        preview_gain(dB, _key, by) { patchDisplay("L", { preview_gain: dB }, by); },
        scan_gains(gains, _key, by) { patchDisplay("L", { scan_gains: gains }, by); },
        output_invert(value, _key, by) { patchDisplay("L", { output_invert: value }, by); },
        // Strips are built only while a histogram stage is on screen.
        ring_view(view, _key, by) {
          s.setState("decoder_eyes", {L:{...s.state.decoder_eyes.L,view},R:{...s.state.decoder_eyes.R,view}}, by);
          pushRingEnabled();
        },
        decoder_eyes() {
          preferences.save("linear_algorithms");
          syncDecoderNode();
        },
        // Rectification (spec §views): on the scan ops' chain, since it moves
        // the scan pipes. Both directions idempotent, no-ops without a triple
        // (activation builds it from the state).
        rectify(value, _key, by) { patchDisplay("L", { rectify: value }, by); },
      },
      commands: {
        async inspectDecoder({ requests }) {
          if (!scanAllowed) return {};
          const frozen = EYES.flatMap(side => {
            const request = requests[side];
            return request ? [[side, freezeInspection(side, request)] as const] : [];
          });
          if (!frozen.length) return {};
          const accessories = captureAccessories(s.connectors, "inspection");
          const result: Partial<Record<Eye, number>> = {};
          for (const [side, inspection] of frozen) {
            inspections[side] = { frame: inspection, accessories };
            result[side] = inspectionIds[side] = inspection.id;
          }
          s.telemetry({ decoder_inspection: { ...inspectionIds } });
          return result;
        },
        async getDecoderInspection({ side, id }) {
          if (!EYES.includes(side)) return null;
          const inspection = inspections[side]?.frame;
          return inspection?.id === id ? inspection : null;
        },
        async saveDecoderInspection({ side, id, path, selectedCell }) {
          const frozen = EYES.includes(side) ? inspections[side] : undefined;
          const inspection = frozen?.frame;
          if (inspection?.id !== id) throw new Error("The frozen frame changed while the save dialog was open");
          if (!isAbsolute(path)) throw new Error("Choose an absolute image path");
          const output = extname(path).toLowerCase() === ".png" ? path : `${path}.png`;
          const sidecar = `${output.slice(0, -4)}.json`;
          const directory = await mkdtemp(join(dirname(output), ".decoder-inspection-"));
          try {
            const { pixels, source, channels, ...info } = inspection;
            const requested = selectedCell === undefined ? inspection.selectedCell : selectedCell;
            const selection = requested && info.cells.some(cell =>
              cell.row === requested.row && cell.column === requested.column) ? requested : null;
            const png = join(directory, "frame.png");
            const json = join(directory, "frame.json");
            const encoding = await writeFramePng(png, pixels, source.width, source.height, channels,
              inspection.kind === "checker" ? 16 : 8);
            const accessories = await frozen?.accessories;
            await writeFile(json, JSON.stringify({
              schema: "foveacam.decoder-inspection.v1",
              side, source, channels, ...info,
              selectedCell: selection,
              ...(inspection.kind === "checker" ? encoding : { png_bit_depth: 8 }),
              inversion_applied_to_samples: false,
              ...(accessories ? { accessories: accessories.document } : {}),
            }, captureJsonReplacer, 2));
            await rename(png, output);
            await rename(json, sidecar);
            return output;
          } finally {
            await rm(directory, { recursive: true, force: true });
          }
        },
        async setDecoderPsfVisible({ visible }) {
          if (typeof visible !== "boolean") return;
          if (!visible) psfFocus.L = psfFocus.R = null;
          if (visible === decoders.psfVisible) return;
          decoders.psfVisible = visible;
          pushRingEnabled();
        },
        async setDecoderPsfFocus({ side, selectedCell, requestId }) {
          if (!EYES.includes(side)) return;
          if (selectedCell && (!Number.isInteger(selectedCell.row) || !Number.isInteger(selectedCell.column))) return;
          if (requestId !== undefined && !Number.isSafeInteger(requestId)) return;
          const current = psfFocus[side];
          if (current?.requestId === requestId && samePsfSelection(current?.selectedCell ?? null, selectedCell)) return;
          psfFocus[side] = selectedCell ? { selectedCell, requestId } : null;
          const node = decoderNodes[side];
          if (decoders.psfVisible && node?.kind === "checker") node.worker.sendParams({ psfFocus: { ...psfFocus } });
        },
        async setCheckerCapture({ side, armed, count }, ctx) {
          if (!EYES.includes(side)) throw new Error("Unknown checker eye");
          const current = s.state.checker_capture[side];
          if (count !== undefined && (!Number.isInteger(count) || count < 1 || count > MAX_CHECKER_SAMPLES))
            throw new Error(`Checker sample count must be 1–${MAX_CHECKER_SAMPLES}`);
          if (armed !== undefined && typeof armed !== "boolean") throw new Error("Invalid checker capture setting");
          s.setState("checker_capture", {
            ...s.state.checker_capture,
            [side]: { armed: armed ?? current.armed, count: count ?? current.count },
          }, callerOf(ctx));
          preferences.save("checker_capture");
        },
        async patchDisplayProfile({ side, patch }, ctx) {
          if (side !== "L" && side !== "R") throw new Error("Unknown display eye");
          patchDisplay(side, patch, callerOf(ctx));
        },
        async setDisplayLinked({ linked, source }, ctx) {
          if (source !== "L" && source !== "R") throw new Error("Unknown display eye");
          if (linked === s.state.display_synced) return;
          const by = callerOf(ctx);
          s.setState("display_synced", linked, by);
          if (linked) patchDisplay(source, s.state.display_profiles[source], by, true);
          saveDisplay();
          void queueScanOp(() => applyProfileGainNow());
        },
        async setScanLinked({ linked, source }, ctx) {
          if (source !== "L" && source !== "R") throw new Error("Unknown scan eye");
          settings.setScanLinked(linked, source, callerOf(ctx));
        },
        async resetZigzagAmplitude({ side, axis }, ctx) {
          if (!EYES.includes(side)) throw new Error("Unknown scan eye");
          if (axis !== 0 && axis !== 1) throw new Error("Unknown Zigzag axis");
          settings.resetZigzagAmplitude(side, ZIGZAG_AMPLITUDE_KEYS[axis], callerOf(ctx));
        },
        async steerEye({ side, pos }) {
          if (!triple || (side !== "L" && side !== "R")) return;
          if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y)) return;
          targetingEpoch++;
          stopVergenceNow();
          const current = centerAngles()[side === "L" ? "l" : "r"];
          const desired = triple.conv.V2A[side](pos);
          eyeTrim[side] = {
            x: eyeTrim[side].x + desired.x - current.x,
            y: eyeTrim[side].y + desired.y - current.y,
          };
          publishScanGeometry();
          motion?.steerable(side);
        },
        async steer(px) {
          targetingEpoch++;
          setTargetFromPixel(px);
          motion?.steerable();
        },
        async finishSteer() {
          if (!scanAllowed || scanActive || startsPending || !triple)
            return false;
          const epoch = targetingEpoch;
          const t = triple;
          let ok = false;
          await queueScanOp(async () => {
            if (
              epoch !== targetingEpoch ||
              !scanAllowed ||
              scanActive ||
              startsPending ||
              triple !== t
            )
              return;
            ok = startVergenceNow("automatic");
            if (ok && vergenceOwner === "automatic") vergenceDeadline.arm(epoch);
          });
          return ok;
        },
        async startVergence() {
          requestManualVergence();
          motion?.steerable();
          // On the scan ops' FIFO chain: engaging must not interleave with a
          // start/stop that is re-arming the same leases.
          let ok = false;
          await queueScanOp(async () => {
            ok = startVergenceNow();
            if (!ok)
              report(
                "mirror-link",
                `auto vergence refused: ${vergenceBlocked?.title ?? "not ready"}`,
                "warning",
              );
          });
          return ok;
        },
        async stopVergence() {
          targetingEpoch++;
          vergenceDeadline.clear();
          await queueScanOp(async () => stopVergenceNow());
        },
        async holdDof(held) {
          holdDof(held);
        },
        async startScan(_arg, ctx) {
          targetingEpoch++;
          vergenceDeadline.clear();
          if (scanActive) return true;
          const signal = ctx?.signal, asked = halts;
          startsPending++;
          syncVergence();
          let ok = false;
          try {
            await queueScanOp(async () => {
              if (signal?.aborted || halts !== asked) return;
              if (vergenceOwner === "automatic") stopVergenceNow();
              ok = await startScanNow(asked, signal);
            });
          } finally {
            startsPending--;
            syncVergence();
          }
          if (!ok && signal) {
            signal.throwIfAborted();
            throw new ConnectorError("refused", scanBlocked?.title ?? "The scan did not start.");
          }
          return ok;
        },
        async stopScan() {
          // The request is visible to a start/restart ALREADY in flight (it
          // must not send its START); it clears when this stop op runs, so a
          // start commanded after it proceeds normally.
          stopsPending++;
          stopWaiting?.();
          await queueScanOp(async () => {
            stopsPending--;
            await stopScanNow();
          });
          publishScanBlocked(null);
        },
        getConfig: connectorCommands.getConfig,
        setConfig: connectorCommands.setConfig,
        capture: connectorCommands.capture,
        async annotate({ note }) {
          if (!recording.node) throw new ConnectorError("not_recording", "No recording is running.");
          recording.node.postAccessories({ kind: "note", note, at: Date.now(), atSteadyNs: hostNowNs().toString() });
        },
        ...captureRecordCommands(() => captureHelper, recording),
        async stagePreviewCapture(snapshot) {
          if (!captureHelper) throw new Error("Capture not ready");
          await captureHelper.stagePreviewCapture(snapshot);
        },
      },
      moves: ["startScan", "setConfig"],
      expose(_state, telemetry) {
        return {
          getConfig: null, setConfig: null, startScan: null, stopScan: null,
          capture: !telemetry.scan ? "scan stopped" : telemetry.recording_active ? "a recording is running" : null,
          annotate: telemetry.recording_active ? null : "no recording is running",
        };
      },
      busy() {
        if (captureHelper?.saving) return "capture in progress";
        return captureRecordBusy(captureHelper, recording);
      },
    };
  });
  return Object.assign(session, { closeCheckerCollections });
}
