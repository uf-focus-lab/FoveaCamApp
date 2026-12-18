// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { setTimeout as sleep } from "node:timers/promises";
import { Protocol } from "core/Controller";
import type { ExposureRecord, MirrorRecord } from "core/Motion";
import { activeController } from "@orchestrator/controller";
import { motionNode, type LeaseFault, type MotionLease } from "@orchestrator/motion-node";
import { ExposureJoin } from "@orchestrator/exposure-record";
import { hostNowNs } from "@orchestrator/time-align";
import { defineResourceSession } from "@orchestrator/resource-session";
import { matchTriple, retryUntil, type CameraLease } from "@orchestrator/registry";
import type { PipeBroker } from "@orchestrator/pipe-session";
import type { RawPipeRegistry } from "@orchestrator/raw-pipe";
import { leaseCalibratedTriple, rawMotionCalibration, type CalibratedTriple } from "@orchestrator/calibration";
import { saveToController, storedCalibrationFor } from "@orchestrator/controller-calibration";
import { report } from "@orchestrator/diagnostics";
import { armVisitCamera, primeVisitCameras, restoreVisitCamera, snapshotVisitCamera, type EyeBudget } from "../multi-fovea/planner/rig-cameras";
import { exposureMismatch } from "../mirror-link/exposure";
import { aimMirrors, centered, steer } from "./aim";
import { locateWideLed } from "./live-alignment";
import { calibrateDynamics, type DynamicsResult, type EyeRecords, type Record2, type RigIdentity, type Sight } from "./contract";
import { drainPreview, openLiveCamera, type LiveFrame } from "./live-camera";
import { BASELINE_FILTER_HZ, CORNER_PER_SETTING, provisional, refineRecord } from "./plant";
import { blockVisits, fitChannels, flashPulseUs, FLASHES_PER_BLOCK, LIVE_EYES, measureTones, measurementEyes, NEUTRAL,
  RINGS_PER_BLOCK, studyBlocks, validateLiveSettings, type ChannelFit, type FlashObservation, type LiveEye,
  type LiveSettings, type RingObservation, type Segment, type VisitRole } from "./study";

const PREVIEW_LIMIT_MS = 180_000;
/** Longest a block may take to gather its exposures. */
const BLOCK_LIMIT_MS = 20_000;
const NOT_BASELINE = "The controller did not grant the baseline profile";
const STREAMS = { L: "L", R: "R" } as const;

function explain(e: unknown) { return e instanceof Error ? e.message : String(e); }

const plain = (record: MirrorRecord) => record as unknown as Record2;

/** The mirror record of one eye from its fitted axes. Gain comes from the
 *  steering fit, else the stored record; limits from the stored record. */
function measuredRecord(eye: LiveEye, channels: ChannelFit[], triple: CalibratedTriple | null,
                        stored: MirrorRecord | null, profileHz: [number, number]): MirrorRecord | null {
  const x = channels.find(c => c.eye === eye && c.axis === "x"), y = channels.find(c => c.eye === eye && c.axis === "y");
  if (!x || !y) return null;
  const steering = triple && ((axis: "x" | "y") => {
    const at = (v: number) => triple.conv.V2A[eye]({ x: axis === "x" ? v : 0, y: axis === "y" ? v : 0 })[axis];
    return Math.abs(at(1) - at(-1)) / 2;
  });
  const gain = (axis: "x" | "y") => steering?.(axis) ?? stored?.[axis].gainRadPerVolt;
  const gx = gain("x"), gy = gain("y");
  if (gx === undefined || gy === undefined) return null;
  const voltageLimit = stored?.voltageLimit ?? Protocol.Limits.DIFFERENTIAL_VOLTS;
  const axis = (fit: ChannelFit, g: typeof gx, a: "x" | "y") => ({
    resonanceHz: fit.resonanceHz, q: fit.q, gainRadPerVolt: g, delayUs: fit.delayUs,
    tiltLimitRad: stored?.[a].tiltLimitRad ?? (typeof g === "number" ? g : g.value) * voltageLimit,
  });
  return {
    x: axis(x, gx, "x"), y: axis(y, gy, "y"),
    filter: { model: "bessel5", measuredHz: BASELINE_FILTER_HZ, profileHz, cornerPerSetting: CORNER_PER_SETTING },
    voltageLimit,
    slewVoltsPerMs: stored?.slewVoltsPerMs ?? Protocol.Limits.SLEW_D_PER_MS / Protocol.Limits.D_PER_VOLT,
  };
}

const segmentsOf = (eye: NonNullable<ExposureRecord["left"]>): Segment[] => eye.segments.map(s => ({
  tUs: Number(s.tUs), durationUs: s.durationUs, p0: s.p0, p1: s.p1, p2: s.p2, p3: s.p3 }));

export default function calibrateDynamicsSession(broker: PipeBroker, rawPipes: RawPipeRegistry) {
  return defineResourceSession("calibrate-dynamics", calibrateDynamics, s => {
    let available = false;
    let fault = false;
    let result: DynamicsResult | null = null;
    let job: { abort: AbortController; promise: Promise<void>; preview: boolean; start: boolean;
      ready: boolean } | undefined;
    const reset = () => s.resetTelemetry(["preparedAt", "blocks", "tones", "result", "stored", "phase", "center",
      "wideSpot", "settings", "message", "rig", "sights", "progress", "saved"]);

    async function execute(settings: LiveSettings, task: NonNullable<typeof job>) {
      const { signal } = task.abort;
      const eyes = measurementEyes(settings.eye);
      const cleanups: Array<() => void | Promise<void>> = [];
      let message = "Calibration ended. Rig restored.";
      const blocks = studyBlocks(settings);
      s.telemetry({ blocks });
      try {
        const controller = activeController();
        if (!controller?.connected || !controller.serialNumber) throw new Error("Connect the controller");
        const triple = settings.autoAlign === false ? null : await leaseCalibratedTriple();
        if (settings.autoAlign !== false && !triple) throw new Error("Auto alignment needs a calibrated camera triple");
        const leases = triple?.leases ?? await retryUntil(matchTriple);
        if (!leases) throw new Error("Connect the configured L/C/R camera rig");
        cleanups.push(() => { for (const lease of Object.values(leases)) lease.release(); });
        signal.throwIfAborted();
        const serials = { C: leases.C.camera.serial, L: leases.L.camera.serial, R: leases.R.camera.serial };
        const stored = await storedCalibrationFor(serials).catch(error => {
          report("calibrate-dynamics", `Could not read controller records (${explain(error)})`, "warning");
          return null;
        });
        const storedRecords = { L: stored?.mirror?.[0] ?? null, R: stored?.mirror?.[1] ?? null };
        s.telemetry({ stored: stored?.mirror ? { L: plain(stored.mirror[0]), R: plain(stored.mirror[1]) } : null });

        const readers = {} as Record<LiveEye, ReturnType<typeof openLiveCamera>>;
        const sights: Partial<Record<LiveEye, Sight>> = {};
        for (const eye of LIVE_EYES) {
          const lease = leases[eye];
          const old = snapshotVisitCamera(lease.camera);
          cleanups.push(() => lease.reconfigure(() => restoreVisitCamera(lease.camera, old)));
          await configurePreview(eye, lease, settings);
          readers[eye] = openLiveCamera(lease, broker, rawPipes);
          cleanups.push(readers[eye].close);
          signal.throwIfAborted();
        }
        const preview = (eye: LiveEye) => {
          const sight = readers[eye].preview(settings);
          const frame = sight && readers[eye].alignmentFrame();
          if (frame) s.frame("alignment" + eye, frame, { tCapture: Date.now() });
          return sight;
        };
        const firmware = controller.firmware;
        const rig: RigIdentity = { controllerSerial: controller.serialNumber, cameraSerials: serials,
          firmware: firmware ? [firmware.major, firmware.minor, firmware.patch].join(".") : "unknown",
          profile: null };
        s.telemetry({ rig });
        if (triple) s.telemetry({ phase: "aligning", message: "Locating the flashing LED in the wide view." });
        const wideSpot = triple ? await locateWideLed(leases.C, broker, rawPipes, settings, signal) : null;
        s.telemetry({ wideSpot });

        const lease = motionNode().acquire("calibrate-dynamics", { profile: "baseline" });
        cleanups.push(() => lease.release());
        let lastFault: LeaseFault | null = null;
        cleanups.push(lease.onFault(f => { lastFault = f; }));
        lease.setCalibration(rawMotionCalibration(controller, serials));
        await lease.energize();
        signal.throwIfAborted();
        const granted = () => {
          rig.profile = controller.grant.profile === "baseline" ? "baseline" : "lifted";
          s.telemetry({ rig: { ...rig } });
          if (rig.profile !== "baseline") throw new Error(NOT_BASELINE);
        };
        granted();
        await steer(lease, NEUTRAL, signal);

        let center = NEUTRAL;
        if (triple && wideSpot) {
          center = await aimMirrors(triple, wideSpot, settings, Protocol.Limits.DIFFERENTIAL_VOLTS, async (pose, text) => {
            s.telemetry({ phase: "aligning", message: text, center: pose });
            await steer(lease, pose, signal);
            await sleep(100, undefined, { signal });
            for (const eye of LIVE_EYES) readers[eye].resetPreview();
            for (let attempt = 0; attempt < 3; attempt++) {
              await sleep(70, undefined, { signal });
              for (const eye of LIVE_EYES) sights[eye] = preview(eye);
              s.telemetry({ sights: { ...sights } });
              if (eyes.every(eye => sights[eye]?.spot)) break;
            }
            return sights;
          });
          for (const eye of LIVE_EYES) readers[eye].resetPreview();
        }
        s.telemetry({ phase: "preview", center, message: triple ? "Verify the centered LED, then start calibration." : eyes.length === 2
          ? "Position the LED in both foveas." : "Position the LED in the " + (eyes[0] === "L" ? "left" : "right") + " fovea." });
        task.preview = true;
        const deadline = performance.now() + PREVIEW_LIMIT_MS;
        while (!task.start) {
          if (!controller.connected) throw new Error("Controller disconnected");
          if (performance.now() >= deadline) throw new Error("Preview timed out. Prepare the rig again.");
          for (const eye of LIVE_EYES) {
            const sight = preview(eye);
            sights[eye] = sight ?? (sights[eye] && { ...sights[eye], ready: false, message: "Waiting for a new frame" });
          }
          if (triple) for (const eye of eyes) {
            const sight = sights[eye];
            if (sight?.ready && !centered(sight)) sights[eye] = { ...sight, ready: false, message: "Off center. Stop and align again." };
          }
          task.ready = eyes.every(eye => sights[eye]?.ready);
          s.telemetry({ sights: { ...sights } });
          await sleep(200, undefined, { signal });
        }
        task.preview = false;

        s.telemetry({ phase: "scanning", message: "Arming hardware triggers." });
        await primeVisitCameras(leases, signal);
        const cameras = {} as Record<LiveEye, EyeBudget>;
        for (const eye of LIVE_EYES) cameras[eye] = (await armVisitCamera(leases[eye], settings.gainDb)).budget;
        const pulseUs = flashPulseUs(settings);
        for (const eye of eyes) {
          const { minPulseUs, maxPulseUs } = cameras[eye];
          if (!(pulseUs >= minPulseUs && pulseUs <= maxPulseUs)) throw new Error(eye + " cannot expose for " + pulseUs + " µs. Lower the LED frequency.");
        }
        await drainPreview(eyes.map(eye => readers[eye]), signal);

        const flashes: FlashObservation[] = [];
        const rings: RingObservation[] = [];
        const timing = Object.fromEntries(LIVE_EYES.map(eye =>
          [eye, { readoutUs: cameras[eye].readoutUs + cameras[eye].guardUs, maxPulseUs: cameras[eye].maxPulseUs }])) as
          Record<LiveEye, { readoutUs: number; maxPulseUs: number }>;
        await acquire(lease, () => lastFault, blocks, center, timing, readers, flashes, rings, settings, signal, granted);

        s.telemetry({ phase: "restoring", message: "Stopping the mirrors and restoring camera settings." });
        lease.halt();
        await steer(lease, NEUTRAL, signal).catch(() => {});
        await drain();
        if (fault) return;

        const { tones, issues: toneIssues } = measureTones(blocks, flashes, rings, settings, Protocol.Limits.D_PER_VOLT);
        const { channels, issues: fitIssues } = fitChannels(tones, eyes, BASELINE_FILTER_HZ * CORNER_PER_SETTING);
        const profileHz: [number, number] = [BASELINE_FILTER_HZ, storedRecords.L?.filter.profileHz[1] ?? 0];
        const records: Partial<Record<LiveEye, EyeRecords>> = {};
        const issues = [...toneIssues, ...fitIssues];
        for (const eye of eyes) {
          const measured = measuredRecord(eye, channels, triple, storedRecords[eye], profileHz);
          if (!measured && channels.some(c => c.eye === eye)) issues.push(eye + " · Needs a steering calibration or a stored record for the gain");
          const refined = measured && refineRecord(storedRecords[eye], measured);
          records[eye] = { stored: storedRecords[eye] && plain(storedRecords[eye]!), measured: measured && plain(measured),
            refined: refined && plain(refined), provisional: !!refined && provisional(refined) };
        }
        result = { schema: "fovea.mirror-dynamics/v2", status: eyes.every(eye => records[eye]?.refined) ? "draft" : "rejected",
          measured: new Date().toISOString(), rig, settings, center, wideSpot, blocks, tones, channels, issues, records,
          observations: { flashes, rings } };
        s.telemetry({ tones });
        message = result.status === "draft" ? "Mirror response measured. Rig restored." : "Incomplete response. " + (issues[0] ?? "");
      } catch (error) {
        if (!signal.aborted || !(error instanceof Error) || error.name !== "AbortError") message = explain(error);
      } finally {
        task.preview = false;
        task.ready = false;
        if (cleanups.length) s.telemetry({ phase: "restoring", message: "Restoring the rig." });
        await drain();
        s.telemetry({ phase: fault ? "fault" : "idle", result: fault ? null : result, settings: null, sights: {}, message });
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

    /** Runs each block's flash visits, then its ring visits, until every
     *  measured eye has its exposures. Frames meet their records in the
     *  shared exposure join. */
    async function acquire(
      lease: MotionLease, lastFault: () => LeaseFault | null, blocks: ReturnType<typeof studyBlocks>,
      center: typeof NEUTRAL, timing: Record<LiveEye, { readoutUs: number; maxPulseUs: number }>,
      readers: Record<LiveEye, ReturnType<typeof openLiveCamera>>,
      flashes: FlashObservation[], rings: RingObservation[], settings: LiveSettings, signal: AbortSignal,
      granted: () => void,
    ) {
      const eyes = measurementEyes(settings.eye);
      const records = new Map<number, ExposureRecord>();
      const frames: Record<LiveEye, Map<number, LiveFrame>> = { L: new Map(), R: new Map() };
      let roles = new Map<number, VisitRole>();
      const counts = { flashes: { L: 0, R: 0 }, rings: { L: 0, R: 0 }, lastRejection: "" };
      const join = new ExposureJoin({
        streams: STREAMS,
        onSlip: (eye, detail) => { counts.lastRejection = eye + " · " + detail; },
        post({ exposureId, stream, sequence }) {
          const eye: LiveEye = stream === "left" ? "L" : "R";
          const record = records.get(exposureId);
          const frame = frames[eye]?.get(sequence);
          frames[eye]?.delete(sequence);
          const side = record && (eye === "L" ? record.left : record.right);
          const role = record?.visitId != null ? roles.get(record.visitId) : undefined;
          if (!record || !side || !role || role.eye !== eye) return;
          if (record.status !== "Ok" || !frame) {
            counts.lastRejection = eye + " · " + (frame ? record.status : "No frame for exposure " + record.id);
            return;
          }
          if (role.kind === "flash") {
            flashes.push({ eye, block: role.block, exposureId, riseUs: Number(side.riseUs), fallUs: Number(side.fallUs),
              spot: frame.spot, invalid: frame.invalid, segments: segmentsOf(side) });
            if (!frame.invalid) counts.flashes[eye]++;
            else counts.lastRejection = eye + " · " + frame.invalid;
          } else {
            const periods = Math.round(record.pulseUs * blocks[role.block].frequencyHz / 1e6);
            rings.push({ eye, block: role.block, exposureId, periods, spread: frame.spread ?? null, invalid: frame.ringInvalid });
            if (!frame.ringInvalid) counts.rings[eye]++;
            else counts.lastRejection = eye + " · " + frame.ringInvalid;
          }
        },
      });
      const off = lease.onExposure(record => {
        records.set(record.id, record);
        if (records.size > 512) records.delete(records.keys().next().value!);
        join.addRecord(record, hostNowNs());
      });
      const seq = { L: readers.L.latestSeq(), R: readers.R.latestSeq() };
      try {
        for (const [index, block] of blocks.entries()) {
          granted();
          for (const eye of eyes) readers[eye].beginSweep();
          for (const kind of ["flash", "ring"] as const) {
            const plan = blockVisits(block, index, settings, { L: center.left, R: center.right }, timing, hostNowNs(), kind === "ring");
            if (!plan.visits.length) continue;
            roles = plan.roles;
            counts.flashes = { L: 0, R: 0 };
            counts.rings = { L: 0, R: 0 };
            try { lease.visits(plan.visits, { repeat: true }); }
            catch (error) {
              throw new Error(block.frequencyHz + " Hz " + block.axis.toUpperCase() + " drive refused · " +
                ((error as { code?: string }).code ?? explain(error)) + ". Lower the amplitude.");
            }
            const goal = kind === "flash" ? FLASHES_PER_BLOCK : RINGS_PER_BLOCK;
            const target = (eye: LiveEye) => kind === "ring" && !plan.visits.some(v => v.eye === eye) ? 0 : goal;
            const tally = kind === "flash" ? counts.flashes : counts.rings;
            const until = performance.now() + BLOCK_LIMIT_MS;
            while (eyes.some(eye => tally[eye] < target(eye))) {
              await sleep(20, undefined, { signal });
              const now = hostNowNs();
              for (const eye of eyes) {
                for (const frame of readers[eye].collect(seq[eye], settings)) {
                  seq[eye] = BigInt(frame.seq);
                  frames[eye].set(frame.seq, frame);
                  join.addFrame({ stream: eye, seq: frame.seq, logTimeNs: frame.atNs, tNs: frame.atNs }, now);
                }
                while (frames[eye].size > 64) frames[eye].delete(frames[eye].keys().next().value!);
              }
              join.flush(now);
              const failure = lastFault();
              if (failure && failure.source !== "actuation" && failure.kind === "plan")
                throw new Error("Drive fault · " + failure.detail);
              if (failure?.source === "actuation") throw new Error("Mirror output " + failure.kind + " · " + failure.detail);
              s.telemetry({ progress: { block: index, blocks: blocks.length, kind,
                flashes: { ...counts.flashes }, rings: { ...counts.rings }, lastRejection: counts.lastRejection } });
              if (performance.now() > until)
                throw new Error(block.frequencyHz + " Hz " + block.axis.toUpperCase() + " · Only " +
                  eyes.map(eye => eye + " " + tally[eye]).join(", ") + " of " + goal + " usable exposures. " +
                  "Check trigger wiring, LED brightness and placement.");
            }
          }
          for (const eye of eyes) {
            const scan = readers[eye].scanFrame(), trail = readers[eye].trailFrame();
            if (scan) s.frame("scan" + index + eye, scan, { tCapture: Date.now() });
            if (trail) s.frame("trail" + index + eye, trail, { tCapture: Date.now() });
          }
        }
      } finally {
        off();
        lease.halt();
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
          result = null;
          s.telemetry({ preparedAt: Date.now(), phase: "preparing", settings: { ...settings }, message: "Checking controller and leasing cameras." });
          const task = { abort: new AbortController(), promise: Promise.resolve(), start: false, preview: false, ready: false };
          job = task;
          task.promise = execute({ ...settings }, task).finally(() => { if (job === task) job = undefined; });
        },
        start() {
          if (!job?.preview || !job.ready) throw new Error("Center one isolated LED in each selected fovea");
          job.start = true;
        },
        stop,
        async save({ eyes }) {
          if (job) throw new Error("Finish the measurement first");
          const current = result;
          if (!current) throw new Error("No measurement to save");
          const picked = eyes.flatMap(eye => {
            const record = current.records[eye]?.refined;
            return record ? [{ kind: "mirror" as const, role: eye, camera: current.rig.cameraSerials[eye],
              record: record as unknown as MirrorRecord }] : [];
          });
          if (!picked.length) throw new Error("No mirror record to save");
          const state = await saveToController(picked);
          s.telemetry({ saved: { at: Date.now(), state } });
        },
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
