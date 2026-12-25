// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Manual-control session — a calibrated L/C/R triple steered by hand: the
// mirrors follow whatever `steer` last set through the motion node, which plans
// the slew. A thin coordinator over the shared display worker. Behavior spec:
// docs/spec/application/manual-control.md.

import { postToMain } from "@orchestrator/main-link";
import { type ServerSession } from "@orchestrator/runtime";
import { defineResourceSession, type ResourceScope } from "@orchestrator/resource-session";
import { acquireTriple, type CalibratedTriple } from "@orchestrator/calibration";
import { createLeaseStatus, useMotionLease, type MotionSession } from "@orchestrator/motion-session";
import { declaredOutput, ownGraph, type Applied, type OwnedGraph } from "@orchestrator/graph";
import { modelledVolts } from "@orchestrator/motion-node";
import { hostNowNs } from "@orchestrator/time-align";
import { guarded } from "@orchestrator/diagnostics";
import { publishSerials, releaseLeases } from "@orchestrator/session-resources";
import {
  ORIGIN_POS,
  radians,
  VOLT_TELEMETRY_INTERVAL_MS,
} from "@orchestrator/fovea-pipeline";
import { activeController } from "@orchestrator/controller";
import { read } from "@orchestrator/store-hub";
import { DEFAULT_BASELINE_MM, resolveBaseline } from "@lib/calibration-data";
import { withinRange } from "@lib/mirror-refusal";
import { createTriggerSync, type PairExposureRequest } from "@orchestrator/trigger-sync";
import type { CompositeParams } from "@orchestrator/composite-pipe";
import { readAnaglyphStyle, subscribeAnaglyphStyle } from "@orchestrator/anaglyph-style";
import { DEFAULT_ANAGLYPH_STYLE, type AnaglyphStyle } from "../../../docs/schema/anaglyph.js";
import { createVisionWorker, type VisionWorkerHandle } from "@orchestrator/vision-worker-host";
import type { DisplayParams, DisplayValues } from "@orchestrator/display-transport";
import { nodeId } from "@lib/orchestrator/graph-contract";
import { type CaptureShot } from "@orchestrator/capture-node";
import { createCaptureHelper, type CaptureHelper } from "@orchestrator/capture-helper";
import { captureRecordBusy, captureRecordCommands } from "@orchestrator/triple-app";
import type { PipeInput, VisionResult } from "@orchestrator/vision-worker-protocol";
import { manualControl, coerceView, type CenterView } from "./contract";
import { createRawRecording } from "@orchestrator/raw-recording";
import { centerPipe, COMPOSITE, DISPLAY, manualControlGraph } from "./graph";
import { type SplitVolts, unifiedSplit, eyeTargets, splitFlags } from "./split";
import { makeMat, matToArray } from "@lib/mat";
import {
  createQMatrix,
  deriveFoveaIntrinsics,
  inverseTriangulate,
  vergeToDistance,
} from "@lib/stereo";
import { RECT } from "@lib/util/geometry";
import type { Point2d } from "core/Geometry";
import { EYES, type Pos } from "@lib/eyes";

export default function manualControlSession(): ServerSession<typeof manualControl> {
  return defineResourceSession("manual-control", manualControl, (s) => {
    let triple: CalibratedTriple | null = null;
    /** Stereo baseline (mm) of the leased rig. */
    let baseline = DEFAULT_BASELINE_MM;
    let worker: VisionWorkerHandle | null = null;

    const now = () => performance.now();

    /** This activation's stream graph (`./graph`). */
    let graph: OwnedGraph | null = null;
    let anaglyphStyle: AnaglyphStyle = DEFAULT_ANAGLYPH_STYLE;

    // Center-frame geometry, learned from the worker's processed center.
    let width = 0;
    let height = 0;

    // Target state — always whatever `steer` last set (no tracker/prediction).
    let target: Point2d = { x: 0, y: 0 };
    let targetAngle: Point2d = { x: 0, y: 0 };
    let distanceOverride: number | null = null;
    let shiftOverride: number | null = null;

    // Modelled mirror volts, refreshed from the motion node for the fovea-wrap
    // homography, the capture snapshot and the pose telemetry.
    const volts: { L: Pos; R: Pos } = { L: { ...ORIGIN_POS }, R: { ...ORIGIN_POS } };

    function refreshVolts(): boolean {
      const pose = motion?.lease.poseAt(hostNowNs());
      let moved = false;
      for (const eye of EYES) {
        const v = modelledVolts(pose, eye);
        if (!v || (v.x === volts[eye].x && v.y === volts[eye].y)) continue;
        volts[eye] = { x: v.x, y: v.y };
        moved = true;
      }
      return moved;
    }

    // Per-eye "split" volt overrides (spec §split): null = follows the unified
    // solution; a PosView drag pins it (override > unified). Any steer reunifies.
    const splitVolts: SplitVolts = unifiedSplit();

    function reunify(): void {
      splitVolts.l = null;
      splitVolts.r = null;
    }

    function publishSplit(): void {
      s.telemetry({ split: splitFlags(splitVolts) });
    }

    // --- targeting ---------------------------------------------------------

    function baseDistance(): number {
      return vergeToDistance(s.state.verge, baseline);
    }
    const baseShiftDeg = (): number => s.state.shift;
    const distance = (): number => distanceOverride ?? baseDistance();
    const shiftDeg = (): number => shiftOverride ?? baseShiftDeg();

    // --- actuation (spec §actuation) -----------------------------------------
    // Each target change goes to the planner once; it plans the slew. Angles
    // need the triple's steering calibration in the motion thread, so nothing
    // is sent before it lands, and the target is re-sent when the calibration
    // or the bound controller changes.

    let motion: MotionSession | null = null;

    function aim(): void {
      if (!triple || !motion?.aimable) return;
      const A = inverseTriangulate(targetAngle, baseline, distance(), radians(shiftDeg()));
      for (const { eye, target } of eyeTargets(A, splitVolts)) motion.follow(eye, target);
    }

    function setTargetFromPixel(px: Point2d): void {
      reunify(); // any target set reunifies (spec §targeting)
      publishSplit();
      target = px;
      distanceOverride = null;
      shiftOverride = null;
      targetAngle = triple?.undistort ? triple.undistort.angular([px], false)[0] : { x: 0, y: 0 };
      s.telemetry({ target, target_angle: targetAngle });
      pushParams(sliceAtParam());
      aim();
    }

    function setTargetFromAngle(angle: Point2d, distance_mm?: number, shift_deg?: number): void {
      reunify(); // programmatic target set reunifies (same rule as a wide drag)
      publishSplit();
      targetAngle = angle;
      distanceOverride = distance_mm ?? null;
      shiftOverride = shift_deg ?? null;
      target = triple?.undistort ? triple.undistort.position([angle], false)[0] : { x: 0, y: 0 };
      s.telemetry({ target, target_angle: targetAngle });
      pushParams(sliceAtParam());
      aim();
    }

    // --- worker params (main computes calibration-derived matrices) -------

    /** Fovea homographies + depth Q-matrix at the current pose — pushed on each
     *  throttled volt update (cheap; the worker uses the latest). */
    function voltParams(): DisplayParams {
      if (!triple) return {};
      const HL = triple.conv.A2H.L(triple.conv.V2A.L(volts.L));
      const HR = triple.conv.A2H.R(triple.conv.V2A.R(volts.R));
      const params: DisplayParams = {
        homographyL: Array.from(HL as unknown as Float64Array),
        homographyR: Array.from(HR as unknown as Float64Array),
      };
      if (triple.undistort) {
        const zoom = Math.max(1, s.state.zoom);
        const Q = createQMatrix(
          deriveFoveaIntrinsics(triple.undistort, triple.conv.V2A.L(volts.L), zoom),
          deriveFoveaIntrinsics(triple.undistort, triple.conv.V2A.R(volts.R), zoom),
          baseline,
        );
        params.qMatrix = Array.from(Q as unknown as Float64Array);
      }
      return params;
    }

    /** The undistorted center pixel the magnified "sliced" view crops around. */
    function sliceAtParam(): DisplayParams {
      const undistort = triple?.undistort;
      const at = undistort ? undistort.position([targetAngle], false)[0] : target;
      return { sliceAt: at };
    }

    function pushParams(params: DisplayParams): void {
      worker?.sendParams(params as Record<string, unknown>);
    }

    /** The composite node draws the selected center view; other views leave it
     *  as it was (spec §views). */
    function compositeParams(view: CenterView): CompositeParams {
      return { mode: view === "disparity" ? "difference" : "anaglyph", style: anaglyphStyle };
    }

    function syncCompositeMode(view: CenterView): void {
      if (view === "disparity" || view === "anaglyph")
        graph?.setParams<"composite">(COMPOSITE, compositeParams(view));
    }

    // --- worker results (publish frames + re-source capture + learn geo) --

    function onResult(r: VisionResult): void {
      const v = r.values as DisplayValues;
      if (v.size) {
        width = v.size.width;
        height = v.size.height;
        s.telemetry({ size: v.size });
      }
      for (const f of r.frames) {
        s.frame(f.name, makeMat(new Uint8Array(f.buffer), [f.height, f.width], f.channels));
      }
    }

    // --- capture ----------------------------------------------------------------

    // Capture NODE via the shared helper (spec §capture) — manual-control is a
    // CONSUMER supplying its triple snapshot; built during activation (null until then).
    let captureHelper: CaptureHelper | null = null;

    /** The capture shot's calibration-derived transforms + per-resource metadata
     *  (spec §capture). */
    function captureSnapshot(reset: boolean, indexed: boolean): CaptureShot {
      refreshVolts();
      const und = triple!.undistort!;
      const { conv } = triple!;
      const zoom = Math.max(1, s.state.zoom);
      const A = { L: conv.V2A.L(volts.L), R: conv.V2A.R(volts.R) };
      const intrinsics = {
        L: deriveFoveaIntrinsics(und, A.L, zoom),
        R: deriveFoveaIntrinsics(und, A.R, zoom),
      };
      const Q = createQMatrix(intrinsics.L, intrinsics.R, baseline);
      const HL = conv.A2H.L(A.L);
      const HR = conv.A2H.R(A.R);
      const size = { width: width / zoom, height: height / zoom };
      const at = und.position([targetAngle], false)[0]!;
      const rect = RECT.fromCenter(at, size);
      const sensor_size = und.sensor_size;
      return {
        reset,
        indexed,
        stackCount: s.state.cap_stack,
        H_L: Array.from(HL as unknown as Float64Array),
        H_R: Array.from(HR as unknown as Float64Array),
        rect,
        meta: {
          wide: reset
            ? { sensor_size, focal: und.focal, center: und.center, fov: und.fov }
            : undefined,
          fovea: { Q: matToArray(Q), baseline, "baseline.unit": "millimeter" },
          left: {
            sensor_size,
            volt: volts.L,
            "volt.unit": "volt",
            angle: A.L,
            "angle.unit": "radian",
            intrinsics: intrinsics.L,
          },
          right: {
            sensor_size,
            volt: volts.R,
            "volt.unit": "volt",
            angle: A.R,
            "angle.unit": "radian",
            intrinsics: intrinsics.R,
          },
        },
      } as CaptureShot;
    }

    // --- recording -------------------------------------------------------------

    const recording = createRawRecording({
      connectors: () => s.connectors,
      id: "recorder/manual-control",
      streams: () =>
        triple && { "left-fovea": triple.leases.L.camera, center: triple.leases.C.camera, "right-fovea": triple.leases.R.camera },
      readMethod: async () => "none",
      // Notify main so the viewer window auto-opens the finished `.fovea`.
      finished: (foveaPath) =>
        postToMain({ type: "recording:finished", path: foveaPath }),
      telemetry: (patch) => s.telemetry(patch),
    });

    // --- trigger-sync (spec §trigger-sync) ------------------------------------

    const motionStatus = createLeaseStatus("manual-control", motion_status => s.telemetry({ motion_status }));

    function exposePairs(request: PairExposureRequest): () => void {
      const held = motion?.lease;
      let id: number | null = null;
      if (held) motionStatus.run("Exposure", () => {
        id = held.expose({
          cameras: request.cameras,
          pulseUs: request.pulseUs,
          afterSettleUs: request.settleUs,
          everyUs: Math.max(1, request.minIntervalMs) * 1000,
        });
      });
      return () => {
        if (held && id !== null) held.cancelExposure(id);
      };
    }

    const triggerSync = createTriggerSync({
      triple: () => triple,
      controller: activeController,
      motion: () => motion?.lease ?? null,
      expose: exposePairs,
      poseReady: () => !!motion?.calibrated && !motion.halted,
      intent: () => s.state.trigger_sync,
      now,
      publish: patch => s.telemetry(patch),
    });

    // --- pose telemetry ---------------------------------------------------------

    function publishPose(): void {
      if (!refreshVolts()) return;
      pushParams(voltParams());
      // Per-eye footprint from the mirror pose, so the boxes diverge while
      // split; {0,0} uncalibrated (A2P.C throws — spec §split).
      const PX = (role: "L" | "R"): Point2d =>
        triple?.undistort ? triple.conv.A2P.C(triple.conv.V2A[role](volts[role]), false) : { x: 0, y: 0 };
      s.telemetry({ volt: { L: { ...volts.L }, R: { ...volts.R } }, L_PX: PX("L"), R_PX: PX("R") });
    }

    // --- lifecycle -------------------------------------------------------

    function initParams(): Record<string, unknown> {
      // The display worker only serves the `sliced` center; disparity/anaglyph/
      // sgbm are native pipes (spec §views). No `view`/depth params: the kernel
      // defaults to sliced and stays there.
      return {
        kind: "display",
        zoom: Math.max(1, s.state.zoom),
        ...voltParams(),
        ...sliceAtParam(),
      };
    }

    /** The worker's input for one declared hold. */
    function pipeInput(role: "L" | "C" | "R", pipeId: string, held: Record<string, Applied>): PipeInput {
      const { width: w, height: h, channels, bytesPerFrame, maxBytes } = declaredOutput(pipeId);
      return { role, shmName: held[pipeId]!.shmName!, width: w, height: h, channels, bytesPerFrame: maxBytes ?? bytesPerFrame };
    }

    // Resource-scoped activation (spec §teardown): an in-flight capture/recording
    // MUST drain before the worker terminates, the graph goes and the leases release,
    // so defers below are registered in REVERSE of the drain (LIFO).
    async function activateSession(scope: ResourceScope): Promise<void> {
      // Progress monitor: an early-return leaves the list FROZEN at its step;
      // idle teardown clears a cancelled spin-up.
      const monitor = s.progressMonitor([
        { id: "lease", label: "Leasing cameras" },
        { id: "pipes", label: "Building the stream graph" },
        { id: "worker", label: "Starting display worker" },
        { id: "capture", label: "Preparing capture" },
        { id: "controller", label: "Wiring controller" },
      ]);
      // Every await precedes the first resource, so a cancellation never strands
      // a half-built graph.
      const style = await readAnaglyphStyle();
      if (scope.cancelled) return;
      anaglyphStyle = style;
      monitor.start("lease");
      const t = await scope.use(() => acquireTriple(s, scope.signal), releaseLeases); // drains LAST
      if (!t) return; // frozen at "Leasing cameras" (contention/fail)
      monitor.done("lease");
      triple = t;
      baseline = resolveBaseline(t.baselineMm);
      s.telemetry({ baseline });
      triggerSync.setActive(true);
      publishSerials(t.leases, scope, s);

      monitor.start("pipes");
      const center = centerPipe(t);
      graph = ownGraph(scope, "manual-control");
      scope.defer(() => {
        graph = null;
      });
      const held = graph.apply(manualControlGraph(t, compositeParams(coerceView(s.state.view))));
      if (t.undistort) {
        s.setState("undistortPipe", center);
        scope.defer(() => s.setState("undistortPipe", null));
      }
      scope.defer(
        subscribeAnaglyphStyle((style) => {
          anaglyphStyle = style;
          syncCompositeMode(coerceView(s.state.view));
        }, anaglyphStyle),
      );
      monitor.done("pipes");

      monitor.start("worker");
      scope.defer(() => {
        worker?.terminate();
        worker = null;
      });
      const { L, C, R } = t.leases;
      const pipes: PipeInput[] = [
        pipeInput("L", nodeId.convert(L.camera.serial), held),
        pipeInput("C", center, held),
        pipeInput("R", nodeId.convert(R.camera.serial), held),
      ];
      worker = createVisionWorker(
        // meterName: the display kernel self-meters into perfSnapshot.workloads.
        { pipes, params: initParams(), meterName: DISPLAY },
        onResult,
      );
      monitor.done("worker");

      monitor.start("capture");
      // Capture node via the shared helper, idle until `captureShot()` (spec
      // §capture): the raw L/R nodes are declared per shot.
      captureHelper = createCaptureHelper({
        connectors: () => s.connectors,
        id: nodeId.win("manual-control", "capture"),
        graphInputs: { center },
        cameras: () =>
          triple ? { left: triple.leases.L.camera, right: triple.leases.R.camera } : null,
        // Full fovea snapshot (undistort required) — null → "Capture not ready".
        snapshot: (reset, indexed) =>
          triple?.undistort ? captureSnapshot(reset, indexed) : null,
        recordingActive: () => recording.active,
        telemetry: (patch) => s.telemetry(patch),
      });
      captureHelper.build();
      monitor.done("capture");

      monitor.start("controller");
      motion = useMotionLease(scope, {
        owner: "manual-control", from: DISPLAY,
        triple: t, aim, refused: (refused) => s.telemetry({ refused }),
        poseLinks: { L: nodeId.undistort(L.camera.serial), R: nodeId.undistort(R.camera.serial) },
        halted: motionStatus.halted,
      });
      scope.defer(() => {
        motion = null;
      });
      // Awaited async drain: an in-flight capture must finish (its streams release)
      // before the worker and the graph tear down, then stop the capture node's worker.
      scope.defer(async () => {
        await Promise.all([recording.stop(), captureHelper?.activeCapture ?? Promise.resolve()]);
        await captureHelper?.stop();
        captureHelper = null;
      });
      // Before the drain: new activity sees "not ready" instead of racing it.
      scope.defer(() => {
        triple = null;
        s.telemetry({ ready: false });
      });
      // Trigger-sync back to free-run (spec §trigger-sync) while the camera
      // leases are live; the engage gate closes first so nothing re-arms.
      scope.defer(async () => {
        triggerSync.setActive(false);
        await triggerSync.stop();
      });
      // Telemetry and retry tick: publishes the pose and retries trigger-sync
      // engagement.
      const ticker = setInterval(() => {
        publishPose();
        triggerSync.tick();
      }, VOLT_TELEMETRY_INTERVAL_MS);
      scope.defer(() => clearInterval(ticker));

      monitor.done("controller");
      s.telemetry({ ready: true });
      monitor.complete(); // spin-up finished — clear the overlay
    }

    return {
      activate: (scope) => activateSession(scope),
      idle() {
        width = height = 0; // after the full drain (leases already released)
        reunify(); // split is session-local — re-entry starts unified
        // Reset stale split/pose telemetry so a re-entry doesn't light the ⟂
        // badge for an actually-unified session. Trigger-sync readouts clear too
        // (disengage already ran in the drain; intent stays latched in state).
        motionStatus.set(null);
        s.resetTelemetry(["split", "L_PX", "R_PX", "trigger", "trigger_blocked", "motion_status"]);
      },
      watch: {
        zoom() {
          pushParams({ zoom: Math.max(1, s.state.zoom), ...voltParams(), ...sliceAtParam() });
        },
        // `view` drives the composite brick's MODE server-side (spec §views):
        // disparity → difference, anaglyph → anaglyph; sliced/sgbm leave it
        // parked (the renderer connects the selected pipe).
        view(view) {
          syncCompositeMode(coerceView(view));
        },
        // Trigger-sync INTENT (spec §trigger-sync): on → engage now if
        // preconditions permit (else `trigger_blocked` + the retry tick);
        // off → back to free-run.
        trigger_sync(on) {
          void triggerSync.setIntent(on);
        },
      },
      commands: {
        async steer(t) {
          if (t.mode === "pixel") setTargetFromPixel(t.value);
          else setTargetFromAngle(t.value, t.distance_mm, t.shift_deg);
        },
        async splitEye({ side, volt }) {
          // Pin one eye to the dragged volt, held until any `steer` reunifies
          // (spec §split; the release keeps the pin).
          splitVolts[side] = withinRange({ ...volt }, motion?.lease.limits()?.[side === "l" ? "L" : "R"].rangeVolts);
          publishSplit();
          aim();
        },
        async previewVolts(queries) {
          if (!triple) return queries.map(() => ({ l: ORIGIN_POS, r: ORIGIN_POS }));
          return queries.map(({ value, distance_mm, shift_deg }) => {
            const A = inverseTriangulate(
              value,
              baseline,
              distance_mm ?? baseDistance(),
              radians(shift_deg ?? baseShiftDeg()),
            );
            return { l: triple!.conv.A2V.L(A.l), r: triple!.conv.A2V.R(A.r) };
          });
        },
        // `capture` and the mixin commands all forward to the helper (guards live inside it).
        async capture({ tag }) {
          if (!captureHelper) throw new Error("Capture not ready");
          await captureHelper.captureShot(tag);
        },
        ...captureRecordCommands(() => captureHelper, recording),
      },
      moves: ["steer"],
      expose: (_state, { ready }) => ({ steer: ready ? null : "the app is not ready" }),
      busy() {
        return captureRecordBusy(captureHelper, recording);
      },
    };
  });
}
