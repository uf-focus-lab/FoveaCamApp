// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { setTimeout as sleep } from "node:timers/promises";
import { BASELINE_LPF_HZ, origin } from "@lib/controller-codec";
import { activeController, type Controller } from "@orchestrator/controller";
import { pingControllerOffset } from "@orchestrator/time-align";
import { controllerNode } from "@orchestrator/controller-node";
import { defineResourceSession } from "@orchestrator/resource-session";
import { matchTriple, retryUntil, type CameraLease } from "@orchestrator/registry";
import type { PipeBroker } from "@orchestrator/pipe-session";
import type { RawPipeRegistry } from "@orchestrator/raw-pipe";
import { probeVisits, VisitController, type VisitEvent, type VisitStatus } from "@orchestrator/visit-controller";
import { armVisitCamera, primeVisitCameras, restoreVisitCamera, snapshotVisitCamera } from "../multi-fovea/planner/rig-cameras";
import { leaseCalibratedTriple } from "@orchestrator/calibration";
import { aimMirrors, centered, steer } from "./aim";
import { locateWideLed } from "./live-alignment";
import type { EyeBudget } from "../multi-fovea/planner/schedule";
import { exposureMismatch } from "../mirror-link/exposure";
import { calibrateDynamics, type LiveDraft, type ResponseDraft, type RigIdentity, type Sight } from "./contract";
import { drainPreview, openLiveCamera } from "./live-camera";
import { frequencyBlocks, frequencyVisit, VISITS_PER_BLOCK, type FrequencyBlock } from "./frequency-plan";
import { estimateResponse, measuredTrace, type ResponseObservation, type Trace } from "./response";
import { estimateLive, type LiveObservation } from "./live-estimate";
import { atCenter, calibrationRail, calibrationVisit, isNeutral, LIVE_EYES, matchExposure, measurementEyes, reversalAt, SWEEP_US,
  validateLiveSettings, VISITS_PER_AXIS, type LiveEye, type LiveSettings } from "./live-plan";

const VISIT_LEAD_US = 65_000;
const VISIT_TOLERANCE_US = 500;
const PREVIEW_LIMIT_MS = 180_000;

function explain(e: unknown) { return e instanceof Error ? e.message : String(e); }

function guard(controller: Controller, signal: AbortSignal) {
  signal.throwIfAborted();
  if (activeController() !== controller || !controller.connected)
    throw new Error("Controller disconnected");
  const { trajectories } = controllerNode().statsSnapshot();
  if (controller.streamSnapshot(1).length || trajectories.some(trajectory => trajectory.state !== "closed"))
    throw new Error("Release other mirror streams and scans before calibration");
}

async function waitClosed(device: VisitController): Promise<VisitStatus> {
  const start = performance.now();
  let state = await device.stop();
  while (!state.closed) {
    if (performance.now() - start > 1_500) throw new Error("Controller did not confirm visit stop");
    await sleep(10);
    state = await device.status();
  }
  return state;
}

async function verifyNeutral(controller: Controller) {
  const link = controller.visitTransport();
  if (!isNeutral(await probeVisits(link), link)) throw new Error("Controller is away from neutral");
}

export default function calibrateDynamicsSession(broker: PipeBroker, rawPipes: RawPipeRegistry) {
  return defineResourceSession("calibrate-dynamics", calibrateDynamics, s => {
    let available = false;
    let fault = false;
    let job: { abort: AbortController; promise: Promise<void>; preview: boolean; start: boolean;
      ready: boolean } | undefined;
    const reset = () => s.resetTelemetry(["preparedAt", "blocks", "response", "traces", "phase", "center", "wideSpot", "observations", "settings", "message", "rig", "sights", "progress", "rejected", "draft"]);

    async function execute(settings: LiveSettings, task: NonNullable<typeof job>) {
      const { signal } = task.abort;
      const eyes = measurementEyes(settings.eye);
      const cleanups: Array<() => void | Promise<void>> = [];
      let message = "Calibration ended. Rig restored.";
      let draft: LiveDraft | null = null;
      let response: ResponseDraft | null = null;
      const study = settings.study === "response";
      const blocks: FrequencyBlock[] = study ? frequencyBlocks(settings.amplitudeV) :
        [0, 90].map(angle => ({ angleDeg: angle as 0 | 90, waveform: "triangle", frequencyHz: 1e6 / (2 * SWEEP_US),
          amplitudeV: settings.amplitudeV }));
      s.telemetry({ blocks });
      try {
        const controller = activeController();
        if (!controller?.rollingVisitCapable || !controller.serialNumber)
          throw new Error("Connect a controller with firmware 2.6 or later");
        const link = controller.visitTransport();
        guard(controller, signal);
        const previous = await probeVisits(link);
        const verified = await controller.visitSettings();
        if (!previous.closed || verified.lpf !== BASELINE_LPF_HZ || !verified.firmware)
          throw new Error("Calibration needs an idle controller with verified 120 Hz LPF");
        if (controller.enabled && !isNeutral(previous, link))
          throw new Error("Return the mirrors to neutral before calibration");
        const triple = settings.autoAlign === false ? null : await leaseCalibratedTriple();
        if (settings.autoAlign !== false && !triple) throw new Error("Auto alignment needs a calibrated camera triple");
        const leases = triple?.leases ?? await retryUntil(matchTriple);
        if (!leases) throw new Error("Connect the configured L/C/R camera rig");
        cleanups.push(() => { for (const lease of Object.values(leases)) lease.release(); });
        guard(controller, signal);
        const readers = {} as Record<LiveEye, ReturnType<typeof openLiveCamera>>;
        const sights: Partial<Record<LiveEye, Sight>> = {};
        for (const eye of LIVE_EYES) {
          const lease = leases[eye];
          const { camera } = lease;
          const old = snapshotVisitCamera(camera);
          cleanups.push(() => lease.reconfigure(() => restoreVisitCamera(camera, old)));
          await configurePreview(eye, lease, settings);
          const raw = openLiveCamera(lease, broker, rawPipes);
          readers[eye] = raw;
          cleanups.push(raw.close);
          guard(controller, signal);
        }
        const preview = (eye: LiveEye) => {
          const sight = readers[eye].preview(settings);
          const frame = sight && readers[eye].alignmentFrame();
          if (frame) s.frame("alignment" + eye, frame, { tCapture: Date.now() });
          return sight;
        };
        const firmware = verified.firmware;
        const rig: RigIdentity = { controllerSerial: controller.serialNumber, lpfHz: BASELINE_LPF_HZ,
          firmware: [firmware.major, firmware.minor, firmware.patch].join("."),
          cameraSerials: { C: leases.C.camera.serial, L: leases.L.camera.serial, R: leases.R.camera.serial } };
        s.telemetry({ rig });
        let positioned = false;
        if (triple) s.telemetry({ phase: "aligning", message: "Locating the flashing LED in the wide view." });
        const wideSpot = triple ? await locateWideLed(leases.C, broker, rawPipes, settings, signal) : null;
        s.telemetry({ wideSpot });
        guard(controller, signal);
        // Enable only at neutral. When the app powered the mirrors, register
        // shutdown before sending ENABLE, including a lost acknowledgement.
        if (!controller.enabled) {
          if (!isNeutral(await probeVisits(link), link)) throw new Error("Controller is away from neutral");
          guard(controller, signal);
          cleanups.push(async () => {
            await controller.disable();
            if (controller.enabled) throw new Error("Mirror output did not disable");
          });
          await controller.enable();
        }
        guard(controller, signal);
        await verifyNeutral(controller);

        cleanups.push(async () => {
          if (!positioned) return;
          try {
            await steer(controller, origin, () => {
              if (!controller.connected) throw new Error("Controller disconnected during restoration");
            });
          } catch (error) {
            if (controller.enabled && controller.connected) await controller.disable();
            throw error;
          }
        });
        let center = origin;
        if (triple && wideSpot) {
          const check = () => guard(controller, signal);
          center = await aimMirrors(triple, wideSpot, settings, calibrationRail(link), async (pose, message) => {
            s.telemetry({ phase: "aligning", message, center: pose });
            check();
            positioned = true;
            await steer(controller, pose, check);
            await sleep(100, undefined, { signal });
            for (const eye of LIVE_EYES) readers[eye].resetPreview();
            for (let attempt = 0; attempt < 3; attempt++) {
              await sleep(70, undefined, { signal });
              check();
              for (const eye of LIVE_EYES) sights[eye] = preview(eye);
              s.telemetry({ sights: { ...sights } });
              if (eyes.every(eye => sights[eye]?.spot)) break;
            }
            return sights;
          });
          for (const eye of LIVE_EYES) readers[eye].resetPreview();
        }
        s.telemetry({ phase: "preview", rig, center, message: triple ? "Verify the centered LED, then start calibration." : eyes.length === 2
          ? "Position the LED in both foveas." : "Position the LED in the " + (eyes[0] === "L" ? "left" : "right") + " fovea." });
        task.preview = true;
        const deadline = performance.now() + PREVIEW_LIMIT_MS;
        while (!task.start) {
          guard(controller, signal);
          if (!controller.enabled) throw new Error("Controller disabled during preview");
          if (performance.now() >= deadline) throw new Error("Preview timed out. Prepare the rig again.");
          for (const eye of LIVE_EYES) {
            const sight = preview(eye);
            sights[eye] = sight ?? (sights[eye] && { ...sights[eye], ready: false, message: "Waiting for a new frame" });
          }
          if (triple) for (const eye of eyes) {
            const sight = sights[eye];
            if (sight?.ready && !centered(sight)) {
              sights[eye] = { ...sight, ready: false, message: "Off center. Stop and align again." };
            }
          }
          task.ready = eyes.every(eye => sights[eye]?.ready);
          s.telemetry({ sights: { ...sights } });
          await sleep(200, undefined, { signal });
        }
        task.preview = false;
        s.telemetry({ phase: "scanning", message: "Arming hardware triggers." });
        await primeVisitCameras(leases, signal);
        guard(controller, signal);
        const cameras = {} as Record<LiveEye, EyeBudget>;
        for (const eye of LIVE_EYES) cameras[eye] = (await armVisitCamera(leases[eye], settings.gainDb)).budget;
        guard(controller, signal);
        await drainPreview(eyes.map(eye => readers[eye]), signal);
        guard(controller, signal);
        const clock = await pingControllerOffset(() => controller.readTimestamp(), { n: 20 });
        if (clock.jitterNs >= 1_000_000n) throw new Error("Unstable controller clock. Check the USB connection.");
        controller.setClockOffsetNs(clock.offsetNs);
        guard(controller, signal);
        const initial = await probeVisits(link);
        if (!initial.closed || initial.run !== previous.run || !atCenter(initial, link, center))
          throw new Error("Controller ownership or mirror position changed");
        const observations: LiveObservation[] = [];
        const events: VisitEvent[] = [];
        const device = new VisitController(link, initial.run + 1, event => events.push(event));
        let attempted = false;
        const cancel = () => {
          if (attempted) void device.stop().catch(() => {});
        };
        signal.addEventListener("abort", cancel);
        cleanups.push(async () => {
          signal.removeEventListener("abort", cancel);
          try {
            if (attempted) {
              // A failed BEGIN can leave the previous closed run intact.
              const state = await device.status();
              if (state.run === initial.run && state.closed) return;
              if (state.run !== device.run) throw new Error("Controller visit ownership changed during restoration");
              await waitClosed(device);
            }
          } catch (error) {
            // If the controller still answers, removing drive takes priority
            // over preserving its previous enabled state after a fault.
            if (controller.enabled && controller.connected) await controller.disable();
            throw error;
          } finally {
            device.dispose();
          }
        });

        let index = 0;
        const samples: ResponseObservation[] = [];
        const traces: Trace[] = [];
        const visits = study ? VISITS_PER_BLOCK : VISITS_PER_AXIS;
        for (const [block, plan] of blocks.entries()) {
          const axis = plan.angleDeg === 90 ? "y" : "x";
          const label = plan.angleDeg + "° · " + plan.frequencyHz + " Hz " + plan.waveform;
          const first = samples.length;
          for (const eye of eyes) readers[eye].beginSweep();
          const counts = { axis, block, blocks: blocks.length, complete: 0, planned: visits * 8,
            lit: { L: 0, R: 0 }, matched: { L: 0, R: 0 }, lastRejection: "" };
          for (let i = 0; i < visits; i++) {
            guard(controller, signal);
            if (!controller.enabled || !controller.clockCalibrated || eyes.some(eye =>
                (leases[eye].camera.clockCalibration?.jitterNs ?? 1_000_000n) >= 1_000_000n))
              throw new Error("Controller and camera clocks must be synchronized");
            const params = await controller.visitSettings();
            const held = await device.status();
            if (params.lpf !== BASELINE_LPF_HZ || params.bias !== verified.bias || params.dv !== verified.dv ||
                held.active || held.staged || held.queued || !atCenter(held, link, center) ||
                (index === 0 ? !held.closed || held.run !== previous.run
                  : held.fault || held.closed || held.run !== device.run))
              throw new Error("120 Hz settings, mirror position or visit ownership changed");
            const startUs = Math.max(held.nowUs, link.estimatedNowUs?.() ?? 0) + VISIT_LEAD_US;
            const turn = study
              ? frequencyVisit(plan, index, startUs, settings, cameras, held, link, center)
              : calibrationVisit(axis, index, startUs, settings, cameras, held, link, center);
            const offsetNs = controller.clockOffsetNs;
            const before = { L: readers.L.latestSeq(), R: readers.R.latestSeq() };
            events.length = 0;
            positioned = true;
            await device.stage(turn, index, startUs, VISIT_TOLERANCE_US, () => {
              guard(controller, signal);
              attempted = true;
            });
            signal.throwIfAborted();
            await device.queue(turn.visit);
            // The last exposure has a verified readout gap inside the
            // trajectory. Wait for the terminal event before reading its ring.
            const finishDeadline = performance.now() + (turn.schedule.endUs - startUs + VISIT_LEAD_US) / 1000 + 300;
            while (!events.some(e => e.kind === "finished" && e.visit === turn.visit)) {
              if (events.some(e => e.status || e.kind === "fault" || e.kind === "cancelled"))
                throw new Error("Controller missed a trigger or strobe. Check the camera trigger and strobe wiring.");
              if (performance.now() > finishDeadline) throw new Error("Controller visit completion timed out");
              await sleep(10, undefined, { signal });
            }
            guard(controller, signal);
            const markers = events.filter(e => e.visit === turn.visit && e.kind === "marker");
            if (markers.length !== turn.schedule.markers.length || new Set(markers.map(e => e.marker)).size !== markers.length)
              throw new Error("Incomplete or duplicate controller exposure events");
            // Strobe completion precedes USB transfer and publication of the raw frame.
            const readDeadline = performance.now() + 300;
            while (eyes.some(eye => readers[eye].latestSeq() - before[eye] < BigInt(markers.length)) &&
                   performance.now() < readDeadline) {
              await sleep(5, undefined, { signal });
            }
            for (const eye of eyes) {
              const detections = readers[eye].collect(before[eye], settings);
              const scan = readers[eye].scanFrame(), trail = readers[eye].trailFrame();
              if (scan) s.frame("scan" + block + eye, scan, { tCapture: Date.now() });
              if (trail) s.frame("trail" + block + eye, trail, { tCapture: Date.now() });
              for (const event of markers) {
                const matched = matchExposure(eye, event, detections, offsetNs, settings.hz);
                if (!matched.observation) { counts.lastRejection = eye + " · " + matched.reason; continue; }
                const data = matched.observation;
                counts.matched[eye]++;
                if (data.spot) counts.lit[eye]++;
                if (study) samples.push({ eye, block, startUs, visit: turn.visit, ...data });
                else observations.push({ eye, axis, visit: turn.visit, ...data,
                  reversalUs: reversalAt(startUs, (data.riseUs + data.fallUs) / 2) });
              }
            }
            index++;
            counts.complete += markers.length;
            if (study) {
              const rows = samples.slice(first);
              traces.splice(block * eyes.length, eyes.length, ...eyes.map(eye =>
                measuredTrace(block, plan, eye, rows, settings.dutyPct)));
            }
            s.telemetry({ ...(study ? { traces: traces.slice() } : { observations: observations.slice() }),
              progress: { ...counts, axis, lit: { ...counts.lit }, matched: { ...counts.matched } },
              message: "Measuring " + label });
          }
          for (const eye of eyes) {
            if (counts.matched[eye] < 0.9 * counts.planned)
              throw new Error(eye + " " + label + " · Only " + counts.matched[eye] + " of " +
                counts.planned + " frames were usable. Check camera timing, brightness and LED placement.");
          }
        }
        signal.throwIfAborted();
        s.telemetry({ phase: "restoring", message: "Stopping the controller and restoring camera settings." });
        // Stop and verify before fitting, including when a data-quality gate fails.
        const releaseVisit = cleanups.pop()!;
        try { await releaseVisit(); }
        catch (error) { fault = true; throw error; }
        await drain();
        signal.throwIfAborted();
        if (fault) return;
        const context = { center, wideSpot, measured: new Date().toISOString(), rig, settings };
        if (study) {
          const result = estimateResponse(blocks, samples, settings);
          response = { ...context, ...result, blocks, observations: samples, schema: "fovea.mirror-frequency-response/v1",
            status: result.issues.length ? "rejected" : "draft" };
          message = result.issues.length ? "Incomplete frequency response. " + result.issues[0] : "Response measured. Rig restored.";
          return;
        }
        const measurement = { ...context, sweepUs: SWEEP_US, observations };
        try {
          const result = estimateLive(observations, { ...settings, sweepUs: SWEEP_US });
          draft = { ...measurement, ...result, schema: "fovea.mirror-dynamics-live-draft/v1", status: "draft" };
          message = "Calibration complete. Rig restored.";
        } catch (error) {
          message = explain(error);
          s.telemetry({ rejected: { ...measurement, schema: "fovea.mirror-dynamics-observations/v1",
            status: "rejected", reason: message } });
        }
      } catch (error) {
        if (!signal.aborted || !(error instanceof Error) || error.name !== "AbortError")
          message = explain(error);
      } finally {
        task.preview = false;
        task.ready = false;
        if (cleanups.length) s.telemetry({ phase: "restoring", message: "Restoring the rig." });
        await drain();
        s.telemetry({ phase: fault ? "fault" : "idle", rig: draft?.rig ?? response?.rig ?? null, response: fault ? null : response,
          settings: null, sights: {}, message, draft: fault ? null : draft });
      }

      async function drain() {
        for (const undo of cleanups.splice(0).reverse()) {
          try { await undo(); }
          catch (error) {
            fault = true;
            message = "Rig restoration failed. " + explain(error);
          }
        }
      }
    }

    async function stop() {
      const task = job;
      task?.abort.abort();
      await task?.promise;
    }

    return {
      activate(scope) {
        available = true;
        fault = false;
        scope.defer(async () => {
          available = false;
          await stop();
        });
      },
      idle: reset,
      busy: () => job ? "mirror calibration in progress" : null,
      commands: {
        prepare(settings) {
          if (!available || job || fault) throw new Error("Mirror calibration is unavailable");
          validateLiveSettings(settings);
          reset();
          s.telemetry({ preparedAt: Date.now(), phase: "preparing", settings: { ...settings }, message: "Checking controller and leasing cameras." });
          const task = { abort: new AbortController(), promise: Promise.resolve(),
            start: false, preview: false, ready: false };
          job = task;
          task.promise = execute({ ...settings }, task).finally(() => { if (job === task) job = undefined; });
        },
        start() {
          if (!job?.preview || !job.ready) throw new Error("Center one isolated LED in each selected fovea");
          job.start = true;
        },
        stop,
      },
    };
  });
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
