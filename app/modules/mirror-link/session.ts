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

import { postToMain } from "@orchestrator/main-link";
import { captureJsonReplacer } from "@lib/capture-preview";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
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
import { chainOf, MIRROR, mirrorLinkGraph, stripPipe, VERGENCE, widePipe } from "./graph";
import { modelledVolts } from "@orchestrator/motion-node";
import { useMotionLease, type MotionSession } from "@orchestrator/motion-session";
import { statusOf } from "@lib/motion-status";
import {
  radians,
  VOLT_TELEMETRY_INTERVAL_MS,
} from "@orchestrator/fovea-pipeline";
import { report } from "@orchestrator/diagnostics";
import { watchStreamFaults } from "@orchestrator/stream-faults";
import type { StreamFaults } from "@lib/orchestrator/stream-faults";
import { same } from "@orchestrator/persist-keys";
import { validGain, ZIGZAG_AMPLITUDE_KEYS } from "./preferences";
import { verticalScanFov } from "./amplitude";
import { clampAutoVergenceTimeout } from "./vergence-timeout";
import { createScanLock } from "./scan-lock";
import { createScanRun } from "./scan-run";
import { createVergenceRun } from "./vergence-run";
import { createPose } from "./pose";
import { createDrawing } from "./drawing";
import { createScanSettings } from "./scan-settings";
import { createGainRun } from "./gain-run";
import { createWiring } from "./wiring";
import { createRecordContext } from "./record-context";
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
import { nodeId } from "@lib/orchestrator/graph-contract";
import { createTriggerOpChain } from "@lib/trigger-sync";
import { deriveFoveaIntrinsics } from "@lib/stereo";
import { TRACK } from "@orchestrator/vergence-tracks";
import { setMatchScales } from "@orchestrator/match-chain";
import type { VergenceResult } from "core/Tracker";
import { hostNowNs } from "@orchestrator/time-align";
import { errorLine } from "@lib/util/errors";
import type { Point2d } from "core/Geometry";
import { EYES, type Eye } from "@lib/eyes";
import { MAX_CHECKER_SAMPLES, mirrorLink, type EyeDisplayPatch } from "./contract";

export default function mirrorLinkSession(): ServerSession<typeof mirrorLink> & { closeCheckerCollections(): Promise<void> } {
  let closeCheckerCollections!: () => Promise<void>;
  const session = defineResourceSession("mirror-link", mirrorLink, (s) => {
    let triple: CalibratedTriple | null = null;

    /** The activation's stream graph (`./graph`) and what runs in it now. */
    let graph: OwnedGraph | null = null;
    const declare = () => {
      if (!graph || !triple) return {};
      return graph.apply(mirrorLinkGraph(triple, {
        rectified: wiring.rectified, readers: wiring.readers, scan: wiring.scanPipes, acquiring: wiring.acquiring,
        vergence: vergence.declared(),
      }));
    };

    let motion: MotionSession | null = null;
    const wiring = createWiring({
      s, declare,
      standingAngles: () => pose.standingAngles(),
      inputOf: (id, moved) => graph!.inputsOf(id, () => queueMicrotask(moved))[0]!,
      linkExposures: (side, pipeId) => motion!.lease.linkExposures(side, pipeId),
      triple: () => triple,
      flown: () => scan.run?.eyes ?? null,
      decoders: () => decoders,
      lock: { stop: side => lock.stop(side), sync: () => lock.sync() },
      attaching: () => scan.allowed,
    });
    const { scanPipes, openReader, closeReader, syncRectify, pushNominalH } = wiring;

    const pose = createPose({
      s,
      triple: () => triple,
      motion: () => motion,
      engaged: () => vergence.engaged,
      looping: () => vergence.looping,
      scanning: () => scan.active,
    });
    const { eyeTrim, voltsFor, centerAngles, projectPx, aim } = pose;

    const vergence = createVergenceRun({
      s, pose,
      optics: () => triple,
      nodes: {
        declare: () => void declare(),
        tell: params => graph!.setParams<"vergence">(VERGENCE, params),
        strip: rect => graph!.setParams<"fovea">(stripPipe(triple!), { rect }),
        scales: scales => setMatchScales(graph!, chainOf(triple!), triple!, scales),
        tap: read => graph!.tap<VergenceResult>(VERGENCE, "control", read),
      },
      tracks: {
        link() { if (motion) for (const side of EYES) motion.lease.attachTrackSource(TRACK[side], MIRROR[side]); },
        drop() { for (const side of EYES) motion?.lease.dropTrack(TRACK[side]); },
      },
      // A scan's needle is a ring, not the dot it is matched against.
      hold: () => scan.active || scan.centring,
      yields: () => scan.starting,
      halted: () => !!motion?.halted,
      queue: op => void queueScanOp(op),
      moved: publishScanGeometry,
    });

    const settings = createScanSettings({ s, publishScanGeometry });
    const { preferences, planFor, saveDisplay } = settings;

    /** Focal length of each fovea at neutral aim, in its frame's pixels. */
    const foveaFocalPx: Record<Eye, number | null> = { L: null, R: null };

    const drawing = createDrawing({
      s, pose, planFor, pushNominalH,
      triple: () => triple,
      eyes: () => scan.run?.eyes ?? null,
    });
    const { refusals, drawSoon } = drawing;

    /** Republishes the drawn geometry on every input that moves or reshapes
     *  the pattern; while scanning, the same inputs schedule the throttled
     *  replan. */
    function publishScanGeometry(): void {
      settings.takeEdits();
      drawSoon();
      if (!triple) return;
      aim();
      scan.scheduleReplace();
    }

    function setTargetFromPixel(px: Point2d): void {
      eyeTrim.L = { x: 0, y: 0 };
      eyeTrim.R = { x: 0, y: 0 };
      pose.target = px;
      pose.targetAngle = triple?.undistort
        ? triple.undistort.angular([px], false)[0]
        : { x: 0, y: 0 };
      vergence.retarget();
      s.telemetry({ target: pose.target, target_angle: pose.targetAngle });
      publishScanGeometry();
    }

    /** Invalidates a queued drag-release engagement when intent changes. */
    let targetingEpoch = 0;

    /** FIFO over camera timing and the scan: a fast toggle must not
     *  interleave an apply with an in-flight restore. */
    const queueScanOp = createTriggerOpChain((e) => {
      if (statusOf(e).kind !== "cancelled") console.error("[mirror-link] scan op failed:", e);
    });

    let readStreamFaults = (): StreamFaults => ({});

    const lock = createScanLock({
      s,
      triple: () => triple,
      eyes: () => scan.run?.eyes ?? null,
      settling: () => scan.editing,
      settledNs: () => scan.settledNs,
      scanPipe: side => scanPipes[side]?.pipeId,
      readers: wiring,
      anchorFor: (...of) => scan.anchorFor(...of),
      playEye: (...of) => scan.playEye(...of),
      exposeEye: (...of) => scan.exposeEye(...of),
    });

    const scan = createScanRun({
      s, pose, settings, drawing, vergence, wiring, lock,
      gains: () => gains,
      readers: { sync: () => pushRingEnabled(), reset: () => resetRingTelemetry() },
      triple: () => triple,
      motion: () => motion,
      streamFaults: () => readStreamFaults(),
      focalPx: side => foveaFocalPx[side],
      queue: queueScanOp,
      publishScanGeometry,
    });

    const cameraIntrinsics: Record<Eye, unknown> = { L: null, R: null };

    const gains = createGainRun({
      s, settings,
      cameras: () => triple?.leases ?? null,
      flown: () => scan.active && scan.run ? { L: scan.run.eyes.L.plan.mode, R: scan.run.eyes.R.plan.mode } : null,
      writing: side => lock.edited(side),
    });

    function patchDisplay(side: Eye, patch: EyeDisplayPatch, by: Author, linked?: boolean): void {
      const { rectifyChanged, gainsChanged } = settings.editDisplay(side, patch, by, linked);
      if (rectifyChanged) void queueScanOp(async () => {
        const failure = syncRectify();
        if (failure !== null) await scan.abort(`scan pipe rebuild failed: ${errorLine(failure)}`);
      });
      if (!gainsChanged || gainQueued) return;
      gainQueued = true;
      void queueScanOp(async () => {
        gainQueued = false;
        await gains.apply();
      });
    }

    /** A queued gain write takes the newest gain when its turn comes. */
    let gainQueued = false;

    // --- chip decoders (spec §reader) ----------------------------------------

    const checkerCollections = createCheckerCollections(progress =>
      s.telemetry({ checker_collecting: progress }));
    closeCheckerCollections = checkerCollections.close;
    const decoders = createDecoders({
      s, checkerCollections, openReader, closeReader,
      triple: () => triple,
      run: () => scan.run,
      scanActive: () => scan.active,
      scanReadout: side => scan.readouts.eyes[side],
      alternating: side => scanPipes[side]?.node.kind === "alternating",
      isRectified: side => wiring.rectified.has(side),
      source: wiring.decoderSource,
    });
    const {
      decoderNodes, inspectionIds, inspections, psfFocus,
      decoderKind, decoderEnabled, pushRingEnabled,
      syncDecoderNode, resetRingTelemetry, buildRingNode, disposeRingNode,
    } = decoders;

    let captureHelper: CaptureHelper | null = null;
    const { checkerCollectionSource, freezeInspection, captureSnapshot } = createRecordContext({
      s, pose, decoders, settings, gainFor: gains.gainFor,
      vergenceStanding: vergence.standing,
      triple: () => triple,
      run: () => scan.run,
      scanActive: () => scan.active,
      scanAllowed: () => scan.allowed,
      readouts: () => scan.readouts,
      lock: side => ({ offsetNs: lock.offsetNs[side], feedback: lock.feedback[side] }),
      lastRecord: scan.lastRecord,
      intrinsic: side => cameraIntrinsics[side],
      isRectified: side => wiring.rectified.has(side),
      warp: side => wiring.pushedH[side],
    });

    // --- recording (spec §recording) ---------------------------------------

    const recording = createRawRecording({
      connectors: () => s.connectors,
      settings: (tell) => {
        const ends = [s.followState(tell), scan.followInForce(tell)];
        return () => { for (const end of ends) end(); };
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
      scanning: () => scan.active && !!scan.run,
      settling: () => scan.settling,
      refusal: () => EYES.flatMap(side => refusals[side] ? [`${side}: ${refusals[side].detail ?? refusals[side].fault}`] : []).join("; ") || null,
      revision: () => EYES.map(side => scan.run?.eyes[side].revision).join("/"),
      exposedAtNs: side => scan.run?.eyes[side].lastOkTriggerNs ?? 0n,
      timing: () => scan.readouts.eyes,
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
      wiring.open();
      scope.defer(() => {
        gains.close();
        wiring.close();
      });
      monitor.done("lease");

      scope.defer(() => queueScanOp(gains.restore));
      if (gains.open()) await queueScanOp(() => gains.apply("preview"));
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
      scope.defer(() => wiring.clearRectify());
      // Ring reader (spec §reader): OPTIONAL, default OFF. Built here only when
      // an eye's decoder is already on; the `decoder_eyes` watch builds/disposes
      // it live. ONE defer, in the same drain position: it stops reading +
      // releases its pipes before the graph and the leases go.
      scope.defer(() => disposeRingNode());
      if (decoderEnabled()) buildRingNode();

      // The vergence loop's crop space (spec §targeting): the wide frame it
      // slices, and the fovea dims the needle scaler's base pairs with a
      // MEASURED magnification (spec disparity-scope §needle-geometry).
      vergence.sees({ wide: sizeOf(t.leases.C.camera), fovea: sizeOf(t.leases.L.camera) });
      // OPTIONAL, default OFF — the same on-demand shape as the ring reader.
      if (s.state.auto_vergence) vergence.start();
      scope.defer(() => vergence.stop());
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
          scan.scheduleReplace();
        },
        halted: (on) => {
          if (on) pose.tracked = false, scan.halted();
          vergence.sync();
        },
        outputOff: scan.outputOff,
        shortfall: volts => {
          s.telemetry({ short: pose.shortOf(volts) });
          pushNominalH();
        },
      });
      scope.defer(() => {
        motion = null;
        pose.tracked = false;
      });
      vergence.linkTracks();
      scope.defer(motion.lease.onExposure(scan.onExposure));
      scope.defer(motion.lease.onFault(scan.onFault));
      // Runs first: the scan stops while the lease and the cameras are live (spec §teardown).
      scope.defer(async () => {
        scan.close();
        decoders.psfVisible = false;
        for (const side of EYES) {
          psfFocus[side] = null;
          delete inspections[side];
          inspectionIds[side] = null;
        }
        s.telemetry({ decoder_inspection: { ...inspectionIds } });
        vergence.clearDeadline();
        gains.close();
        wiring.close();
        await queueScanOp(async () => {
          try {
            vergence.stop();
          } catch (e) {
            report("mirror-link", `vergence stop failed on teardown: ${errorLine(e)}`, "warning");
          }
          try {
            await scan.stopNow();
          } catch (e) {
            report("mirror-link", `scan stop failed on teardown: ${errorLine(e)}`, "warning");
          } finally {
            await gains.restore();
          }
        });
      });

      scan.open();
      // Telemetry tick: watches for missing exposures.
      const ticker = setInterval(() => {
        scan.tick();
        const A = centerAngles();
        const V = voltsFor(A);
        // The scan's centre while it runs, else where the mirrors are.
        const pose = scan.active ? null : motion?.lease.poseAt(hostNowNs());
        const volt = { L: modelledVolts(pose, "L") ?? V.l, R: modelledVolts(pose, "R") ?? V.r };
        s.telemetry({
          volt,
          L_PX: projectPx(t.conv.V2A.L(volt.L)),
          R_PX: projectPx(t.conv.V2A.R(volt.R)),
          perf: { motion: scan.motionPerf() },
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
          const byHand = vergence.set({ verge: s.state.verge });
          publishScanGeometry();
          if (byHand) motion?.steerable();
        },
        shift() {
          const byHand = vergence.set({ v_shift: radians(s.state.shift) });
          publishScanGeometry();
          if (byHand) motion?.steerable();
        },
        baseline() {
          vergence.sync();
          publishScanGeometry();
        },
        tuning() {
          vergence.retune();
        },
        auto_vergence(on) {
          targetingEpoch++;
          vergence.byHand();
          void queueScanOp(async () => {
            if (on) vergence.start();
            else vergence.stop();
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
            for (const side of EYES) if (!s.state.snake_lock[side]) lock.stop(side);
            lock.sync();
          });
        },
        // Gain rides the SAME FIFO chain as the exposure ops (spec §gain) — a
        // drag must never interleave with an apply/restore on the same lease.
        gain(dB, _key, by) {
          if (!validGain(dB)) return;
          const mode = gains.context();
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
          if (!scan.allowed) return {};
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
          void queueScanOp(() => gains.apply());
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
          vergence.stop();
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
          if (!scan.allowed || scan.active || scan.starting || !triple)
            return false;
          const epoch = targetingEpoch;
          const t = triple;
          let ok = false;
          await queueScanOp(async () => {
            if (
              epoch !== targetingEpoch ||
              !scan.allowed ||
              scan.active ||
              scan.starting ||
              triple !== t
            )
              return;
            ok = vergence.startAutomatic(epoch);
          });
          return ok;
        },
        async startVergence() {
          targetingEpoch++;
          vergence.byHand();
          motion?.steerable();
          // On the scan ops' FIFO chain: engaging must not interleave with a
          // start/stop that is re-arming the same leases.
          let ok = false;
          await queueScanOp(async () => {
            ok = vergence.start();
            if (!ok)
              report(
                "mirror-link",
                `auto vergence refused: ${vergence.blocked?.title ?? "not ready"}`,
                "warning",
              );
          });
          return ok;
        },
        async stopVergence() {
          targetingEpoch++;
          vergence.clearDeadline();
          await queueScanOp(async () => vergence.stop());
        },
        async holdDof(held) {
          vergence.holdDof(held);
        },
        async startScan(_arg, ctx) {
          targetingEpoch++;
          vergence.clearDeadline();
          const signal = ctx?.signal, ok = await scan.start(signal);
          if (!ok && signal) {
            signal.throwIfAborted();
            throw new ConnectorError("refused", scan.blocked?.title ?? "The scan did not start.");
          }
          return ok;
        },
        stopScan: scan.stop,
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
