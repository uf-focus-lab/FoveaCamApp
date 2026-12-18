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

import { type ServerSession } from "@orchestrator/runtime";
import { defineResourceSession, type ResourceScope } from "@orchestrator/resource-session";
import { acquireTriple, loadMotionCalibration, type CalibratedTriple } from "@orchestrator/calibration";
import { registerGraphWiring } from "@orchestrator/graph-topology";
import { motionNode, type MotionLease } from "@orchestrator/motion-node";
import { hostNowNs } from "@orchestrator/time-align";
import { report } from "@orchestrator/diagnostics";
import { DisposerBag, publishSerials, releaseLeases } from "@orchestrator/session-resources";
import {
  ORIGIN_POS,
  radians,
  VOLT_TELEMETRY_INTERVAL_MS,
} from "@orchestrator/fovea-pipeline";
import { activeController, type Controller } from "@orchestrator/controller";
import { read } from "@orchestrator/store-hub";
import { DEFAULT_BASELINE_MM, resolveBaseline } from "@lib/calibration-data";
import { createTriggerSync, type PairExposureRequest } from "@orchestrator/trigger-sync";
// --- center-tile native views (spec §views) ---
import {
  createStereoPipe,
  SIGNED_DISPARITY_HEATMAP_RANGE,
  SIGNED_DISPARITY_WINDOW,
  type StereoHandle,
  type StereoPipeSeam,
} from "@orchestrator/stereo-pipe";
import {
  createHeatmapPipe,
  type HeatmapHandle,
  type HeatmapPipeSeam,
} from "@orchestrator/heatmap-pipe";
import {
  createCompositePipe,
  type CompositeHandle,
  type CompositeParams,
  type CompositePipeSeam,
} from "@orchestrator/composite-pipe";
import { readAnaglyphStyle, subscribeAnaglyphStyle } from "@orchestrator/anaglyph-style";
import { DEFAULT_ANAGLYPH_STYLE, type AnaglyphStyle } from "../../../docs/schema/anaglyph.js";
import { createVisionWorker, type VisionWorkerHandle } from "@orchestrator/vision-worker-host";
import type { DisplayParams, DisplayValues } from "@orchestrator/display-transport";
import {
  advertiseHomographyUndistortPipe,
  advertiseUndistortPipe,
  retireUndistortPipe,
  type UndistortPipeSeam,
} from "@orchestrator/undistort-pipe";
import { conversionComputeH, startHomographyFeeder } from "@orchestrator/homography-feeder";
import { pushHomography } from "core/Aravis";
import { nodeId } from "@lib/orchestrator/graph-contract";
import type { PipeBroker } from "@orchestrator/pipe-session";
import { type RawPipeRegistry } from "@orchestrator/raw-pipe";
import { type CaptureShot } from "@orchestrator/capture-node";
import { createCaptureHelper, type CaptureHelper } from "@orchestrator/capture-helper";
import type { PipeInput, VisionResult } from "@orchestrator/vision-worker-protocol";
import { manualControl, coerceView, type CenterView } from "./contract";
import { createRecording } from "./recording";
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
import type { Pos } from "@lib/eyes";

export default function manualControlSession(
  broker: PipeBroker,
  undistortSeam: UndistortPipeSeam,
  rawPipes: RawPipeRegistry,
  // Center-tile native view seams (spec §views): the COMPOSITE brick
  // (disparity/anaglyph) + the STEREO SGBM chain (heatmap). Injected so the
  // session unit-tests without native core — same pattern as disparity-scope.
  stereoSeam: StereoPipeSeam,
  heatmapSeam: HeatmapPipeSeam,
  compositeSeam: CompositePipeSeam,
): ServerSession<typeof manualControl> {
  return defineResourceSession("manual-control", manualControl, (s) => {
    let triple: CalibratedTriple | null = null;
    /** Stereo baseline (mm) of the leased rig. */
    let baseline = DEFAULT_BASELINE_MM;
    let lease: MotionLease | null = null;
    let worker: VisionWorkerHandle | null = null;

    const now = () => performance.now();

    // --- center-tile native view pipes (spec §views) ---------------------
    // Created at activate over the L/R undistorted sources; parked until the
    // renderer connects the selected pipe (consumer gate). The COMPOSITE
    // brick backs disparity/anaglyph (mode retuned from `state.view`), the
    // STEREO SGBM + heatmap back the sgbm view.
    let stereo: StereoHandle | null = null;
    let stereoHeatmap: HeatmapHandle | null = null;
    let composite: CompositeHandle | null = null;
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
      const pose = lease?.poseAt(hostNowNs());
      let moved = false;
      for (const [eye, side] of [["L", pose?.left], ["R", pose?.right]] as const) {
        const v = side?.mirror?.volts ?? side?.volts;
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

    /** The controller the motion calibration was (or is being) loaded for. */
    let calibratedFor: Controller | null = null;
    let disposeCalibration: (() => void) | null = null;
    let calibrated = false;
    let aimedAt: Controller | null = null;

    function aim(): void {
      const bound = motionNode().bound;
      if (!lease || !triple || !calibrated || !bound?.connected) return;
      aimedAt = bound;
      const A = inverseTriangulate(targetAngle, baseline, distance(), radians(shiftDeg()));
      try {
        for (const { eye, target } of eyeTargets(A, splitVolts)) lease.follow(eye, target);
      } catch (error) {
        report("manual-control", `Mirror target refused: ${(error as Error)?.message ?? error}`, "warning");
      }
    }

    async function calibrate(): Promise<void> {
      const controller = activeController();
      const t = triple;
      if (!lease || !t || !controller || calibratedFor === controller) return;
      disposeCalibration?.();
      disposeCalibration = null;
      calibratedFor = controller;
      try {
        const loaded = await loadMotionCalibration(t, controller, () => {
          if (calibratedFor === controller) calibratedFor = null;
        });
        if (calibratedFor !== controller || !lease || triple !== t) return loaded.dispose();
        disposeCalibration = loaded.dispose;
        lease.setCalibration(loaded.calibration);
        calibrated = true;
        aim();
      } catch (error) {
        report("manual-control", `Mirror calibration unavailable: ${(error as Error)?.message ?? error}`);
      }
    }

    function releaseCalibration(): void {
      disposeCalibration?.();
      disposeCalibration = null;
      calibratedFor = null;
      calibrated = false;
      aimedAt = null;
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

    // --- center-tile composite mode (spec §views) ------------------------

    /** Composite params for a center view: `disparity` → difference, else
     *  anaglyph at the configured style. `style` always rides along — the native
     *  `setParams` REPLACES the whole spec, so a mode-only retune would clobber
     *  it (disparity-scope's idiom). */
    function compositeParamsFor(view: CenterView): CompositeParams {
      return {
        mode: view === "disparity" ? "difference" : "anaglyph",
        style: anaglyphStyle,
      };
    }

    /** Retune the composite brick from the selected view + current style. Only
     *  the two composite views retune; `sliced`/`sgbm` leave it parked. */
    function syncCompositeMode(view: CenterView): void {
      if (view === "disparity" || view === "anaglyph")
        composite?.retune(compositeParamsFor(view));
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

    // The center pipe the vision worker consumes — capture's one-shot read rides
    // it; stays connected the whole active span so the producer is live.
    let centerPipe: { shmName: string; maxBytes: number; channels: number } | null = null;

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

    // --- recording (reads leases.L/C/R.camera.stream directly; unchanged) --

    const recording = createRecording({
      getTriple: () => triple,
      rawPipes,
      // Connect a raw pipe for the recorder node (refcount++ → gate);
      // inject the JS-side significantBits the native spec drops.
      connect: (pipeId) => {
        const handle = broker.connect(pipeId);
        const injected = rawPipes.specOf(pipeId);
        return {
          shmName: handle.shmName,
          spec: injected
            ? { ...handle.spec, significantBits: injected.significantBits }
            : handle.spec,
          release: () => void broker.disconnect(pipeId),
        };
      },
      // Notify main so the viewer window auto-opens the finished `.fovea`.
      finished: (foveaPath) =>
        process.parentPort?.postMessage({ type: "recording:finished", path: foveaPath }),
      telemetry: (patch) => s.telemetry(patch),
    });

    // --- trigger-sync (spec §trigger-sync) ------------------------------------

    function exposePairs(request: PairExposureRequest): () => void {
      const held = lease;
      if (!held) return () => {};
      try {
        const id = held.expose({
          cameras: request.cameras,
          pulseUs: request.pulseUs,
          afterSettleUs: request.settleUs,
          everyUs: Math.max(1, request.minIntervalMs) * 1000,
        });
        return () => held.cancelExposure(id);
      } catch (error) {
        report("manual-control", `Exposure refused: ${(error as Error)?.message ?? error}`, "warning");
        return () => {};
      }
    }

    const triggerSync = createTriggerSync({
      triple: () => triple,
      controller: activeController,
      motion: () => lease,
      expose: exposePairs,
      poseReady: () => calibrated,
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

    /** Connect a pipe by id (refcount++ → gate) → worker input. */
    function connectPipe(role: "L" | "C" | "R", pipeId: string, ids: string[]): PipeInput {
      const handle = broker.connect(pipeId);
      ids.push(pipeId);
      const { width: w, height: h, channels, bytesPerFrame, maxBytes } = handle.spec;
      return { role, shmName: handle.shmName, width: w, height: h, channels, bytesPerFrame: maxBytes ?? bytesPerFrame };
    }

    // Resource-scoped activation (spec §teardown): an in-flight capture/recording
    // MUST drain before the worker terminates + pipes disconnect + leases release,
    // so defers below are registered in REVERSE of the drain (LIFO).
    async function activateSession(scope: ResourceScope): Promise<void> {
      // Progress monitor: an early-return leaves the list FROZEN at its step;
      // idle teardown clears a cancelled spin-up.
      const monitor = s.progressMonitor([
        { id: "lease", label: "Leasing cameras" },
        { id: "pipes", label: "Building undistort pipes" },
        { id: "worker", label: "Starting display worker" },
        { id: "capture", label: "Preparing capture" },
        { id: "controller", label: "Wiring controller" },
      ]);
      // Every await precedes the first resource, so a cancellation never strands
      // a half-built graph.
      const [legacyConfig, style] = await Promise.all([
        read<{ baseline_distance_mm?: number }>(["config"], {}),
        readAnaglyphStyle(),
      ]);
      if (scope.cancelled) return;
      anaglyphStyle = style;
      monitor.start("lease");
      const t = await scope.use(() => acquireTriple(s, scope.signal), releaseLeases); // drains LAST
      if (!t) return; // frozen at "Leasing cameras" (contention/fail)
      monitor.done("lease");
      triple = t;
      baseline = resolveBaseline(t.baselineMm, legacyConfig.baseline_distance_mm);
      s.telemetry({ baseline });
      triggerSync.setActive(true);
      // DISPLAY-ONLY: label the leased triple by role (L/C/R) in the profiler.
      scope.defer(
        registerGraphWiring({
          roles: {
            [t.leases.L.camera.serial]: "L",
            [t.leases.C.camera.serial]: "C",
            [t.leases.R.camera.serial]: "R",
          },
          nodes: [],
          edges: [],
        }),
      );

      // Advertise the center `undistort:<serial>` pipe (spec §views). Registered
      // before the worker's defer → retires AFTER consumers disconnect (LIFO).
      monitor.start("pipes");
      let undistortC: string | null = null;
      if (t.undistort) {
        undistortC = advertiseUndistortPipe(
          undistortSeam,
          t.leases.C.camera,
          t.undistort.calibration,
        );
        s.setState("undistortPipe", undistortC);
        scope.defer(() => {
          retireUndistortPipe(undistortSeam, undistortC!);
          s.setState("undistortPipe", null);
        });
      }

      // L/R mirror-steered HOMOGRAPHY undistort bricks, fed H(mirrorAt(t)) at
      // ~200 Hz — the renderer binds these for the L/R main views (spec §views).
      // The kernel keeps consuming the raw CONVERT L/R inputs below.
      const computeH = conversionComputeH(t.conv);
      const homographyIds: Record<"L" | "R", string> = { L: "", R: "" };
      for (const side of ["L", "R"] as const) {
        const pipeId = advertiseHomographyUndistortPipe(undistortSeam, t.leases[side].camera);
        homographyIds[side] = pipeId;
        const stopFeeder = startHomographyFeeder({
          pipeId,
          side,
          computeH,
          push: pushHomography,
        });
        scope.defer(() => {
          stopFeeder(); // stop pushing BEFORE the brick detaches
          retireUndistortPipe(undistortSeam, pipeId);
        });
      }
      // The L/R UNDISTORTED (homography-warped) sources the STEREO + COMPOSITE
      // center-view bricks want (spec §views); convert fallback on an
      // uncalibrated fovea cam.
      const warpedSources: Record<"L" | "R", string> = {
        L: t.undistort ? homographyIds.L : nodeId.convert(t.leases.L.camera.serial),
        R: t.undistort ? homographyIds.R : nodeId.convert(t.leases.R.camera.serial),
      };

      // STEREO SGBM + HEATMAP + COMPOSITE bricks (spec §views): the center
      // tile's disparity/anaglyph/sgbm options, parked until the renderer
      // connects the selected pipe (consumer gate). Node ids under a
      // "manual"/"manual-composite" scope. Dims from the L camera.
      const camL = t.leases.L.camera;
      const stereoDims = {
        maxWidth: camL.getFeatureInt("Width"),
        maxHeight: camL.getFeatureInt("Height"),
      };
      // Retire the center-view bricks before the undistort retirers above
      // (registered later → drains earlier; LIFO).
      scope.defer(() => {
        stereoHeatmap?.retire();
        stereoHeatmap = null;
        stereo?.retire();
        stereo = null;
        composite?.retire();
        composite = null;
      });
      stereo = createStereoPipe(
        stereoSeam,
        warpedSources.L,
        warpedSources.R,
        nodeId.stereo("manual"),
        // Fixed symmetric −256…+255 window (sgbm-signed-range.md): foveated gaze
        // makes disparity SIGNED.
        { ...stereoDims, params: SIGNED_DISPARITY_WINDOW },
      );
      stereoHeatmap = createHeatmapPipe(
        heatmapSeam,
        stereo.pipeId,
        nodeId.heatmap(stereo.pipeId, "view"),
        // Normalization PINNED to the −256…+255 window (sgbm-signed-range.md).
        { ...stereoDims, params: SIGNED_DISPARITY_HEATMAP_RANGE },
      );
      // COMPOSITE (disparity/anaglyph): the configured anaglyph style for the
      // initial attach, then watched for LIVE retunes (disposed on idle).
      const view0 = coerceView(s.state.view);
      composite = createCompositePipe(
        compositeSeam,
        warpedSources.L,
        warpedSources.R,
        nodeId.stereo("manual-composite"),
        { ...stereoDims, params: compositeParamsFor(view0) },
      );
      syncCompositeMode(view0);
      scope.defer(
        subscribeAnaglyphStyle((style) => {
          anaglyphStyle = style;
          syncCompositeMode(coerceView(s.state.view)); // retune iff a composite view is up
        }, anaglyphStyle),
      );
      monitor.done("pipes");

      monitor.start("worker");
      const pipeIds: string[] = [];
      const taps = new DisposerBag();
      // Worker + pipes drain AFTER the awaited capture/recording drain. Terminate
      // the worker BEFORE dropping the gate.
      scope.defer(() => {
        worker?.terminate();
        worker = null;
        for (const id of pipeIds) broker.disconnect(id);
        taps.dispose();
      });
      const centerInput = connectPipe(
        "C",
        undistortC ?? nodeId.convert(t.leases.C.camera.serial),
        pipeIds,
      );
      centerPipe = {
        shmName: centerInput.shmName,
        maxBytes: centerInput.bytesPerFrame,
        channels: centerInput.channels,
      };
      scope.defer(() => {
        centerPipe = null;
      });
      const pipes: PipeInput[] = [
        connectPipe("L", nodeId.convert(t.leases.L.camera.serial), pipeIds),
        centerInput,
        connectPipe("R", nodeId.convert(t.leases.R.camera.serial), pipeIds),
      ];
      publishSerials(t.leases, taps, s);
      worker = createVisionWorker(
        // meterName: the display kernel self-meters into perfSnapshot.workloads.
        { pipes, params: initParams(), meterName: nodeId.win("manual-control", "display") },
        onResult,
      );
      monitor.done("worker");

      monitor.start("capture");
      // Capture node via the shared helper, idle until `captureShot()` (spec
      // §capture): raw L/R producers advertised/connected ON DEMAND per shot.
      captureHelper = createCaptureHelper({
        id: nodeId.win("manual-control", "capture"),
        broker,
        rawPipes,
        graphInputs: {
          left: `camera/${t.leases.L.camera.serial}/raw`,
          right: `camera/${t.leases.R.camera.serial}/raw`,
          center: undistortC ?? nodeId.convert(t.leases.C.camera.serial),
        },
        cameras: () =>
          triple ? { left: triple.leases.L.camera, right: triple.leases.R.camera } : null,
        centerPipe: () => centerPipe,
        // Full fovea snapshot (undistort required) — null → "Capture not ready".
        snapshot: (reset, indexed) =>
          triple?.undistort ? captureSnapshot(reset, indexed) : null,
        recordingActive: () => recording.active,
        telemetry: (patch) => s.telemetry(patch),
      });
      captureHelper.build();
      monitor.done("capture");

      monitor.start("controller");
      lease = motionNode().acquire("manual-control", { from: nodeId.win("manual-control", "display") });

      // --- teardown (LIFO — reverse of drain; spec §teardown) -----------
      // Releases the mirrors after trigger-sync and the capture drain.
      scope.defer(async () => {
        releaseCalibration();
        const held = lease;
        lease = null;
        await held?.release();
      });
      // Awaited async drain: an in-flight capture must finish (raw pipes release)
      // before the worker + pipes tear down, then stop the capture node's worker.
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
      // Telemetry and retry tick: publishes the pose, loads the calibration
      // for a newly bound controller, re-sends the target after a reconnect
      // and retries trigger-sync engagement.
      const ticker = setInterval(() => {
        void calibrate();
        if (calibrated && motionNode().bound !== aimedAt) aim();
        publishPose();
        triggerSync.tick();
      }, VOLT_TELEMETRY_INTERVAL_MS);
      scope.defer(() => clearInterval(ticker));
      void calibrate();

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

        s.resetTelemetry(["split", "L_PX", "R_PX", "trigger", "trigger_blocked"]);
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
          splitVolts[side] = { ...volt };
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
        // Legacy `capture`/`getPreview` + the mixin `captureShot`/
        // `getCapturePreview` all forward to the helper (guards live inside it).
        async capture({ tag }) {
          if (!captureHelper) throw new Error("Capture not ready");
          await captureHelper.captureShot(tag);
        },
        async quickCapture({ path, preview }) {
          if (!captureHelper) throw new Error("Capture not ready");
          return captureHelper.quickCapture(path, preview);
        },
        async captureShot({ tag }) {
          if (!captureHelper) throw new Error("Capture not ready");
          await captureHelper.captureShot(tag);
        },
        async getPreview({ resource, index }) {
          return captureHelper ? captureHelper.getPreview(resource, index) : null;
        },
        async getCapturePreview({ resource, index }) {
          return captureHelper ? captureHelper.getPreview(resource, index) : null;
        },
        async saveCapture({ path, format }) {
          await captureHelper?.save(path, format);
        },
        async discardCapture() {
          await captureHelper?.discard();
        },
        async startRecording({ path }) {
          // Exclusivity (spec §capture): refuse a recording while a capture shot
          // holds the raw L/R pipes.
          if (captureHelper?.capturing) return false;
          return recording.start(path);
        },
        async stopRecording() {
          await recording.stop();
        },
      },
      busy() {
        if (captureHelper?.capturing) return "capture in progress";
        if (recording.active) return "recording in progress";
        return null;
      },
    };
  });
}
