// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The optical lock moves only a Snake's phase anchor: the mirror path and its exposures
// shift together. spec: docs/spec/application/mirror-link.md#optical-lock

import { EYES, type Eye } from "@lib/eyes";
import { statusOf } from "@lib/motion-status";
import { nodeId } from "@lib/orchestrator/graph-contract";
import { errorLine } from "@lib/util/errors";
import type { CalibratedTriple } from "@orchestrator/calibration";
import { report } from "@orchestrator/diagnostics";
import type { ServerSession } from "@orchestrator/runtime";
import { hostNowNs } from "@orchestrator/time-align";
import { createVisionWorker } from "@orchestrator/vision-worker-host";
import type { mirrorLink } from "./contract";
import { firstPassNs, type EyeRun } from "./eye-run";
import type { PhaseFrames, PhaseResult, PictureFault } from "./optical-detector";
import { OpticalLock, phaseSamplingPlan, unknownDrift, type ClockDrift, type LockStatus } from "./optical-lock";
import type { ScanRun } from "./scan-run";
import type { Wiring } from "./wiring";

export interface ScanLockDeps {
  s: Pick<ServerSession<typeof mirrorLink>, "state" | "telemetry">;
  triple(): Pick<CalibratedTriple, "leases"> | null;
  /** What each eye flies, null while none does. */
  eyes(): Record<Eye, EyeRun> | null;
  /** An edit waits for its settle. */
  settling(): boolean;
  settledNs(): bigint;
  scanPipe(side: Eye): string | undefined;
  readers: Pick<Wiring, "openReader" | "closeReader">;
  anchorFor: ScanRun["anchorFor"];
  playEye: ScanRun["playEye"];
  exposeEye: ScanRun["exposeEye"];
}

export function createScanLock({ s, triple, eyes, settling, settledNs, scanPipe, readers, anchorFor, playEye, exposeEye }: ScanLockDeps) {
  const { openReader, closeReader } = readers;
  /** Offset of each eye's phase anchor (ns). */
  const offsetNs: Record<Eye, number> = { L: 0, R: 0 };
  /** Learned by the lock, kept while a scan runs: an edit may replace the lock, not the clocks. */
  const clockDrift: Record<Eye, ClockDrift> = { L: unknownDrift(), R: unknownDrift() };

  // A sample counts once every exposure taken at the previous offset has drained.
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
    const t = triple();
    for (const side of EYES) {
      const eye = eyes()?.[side];
      if (!t || !eye || !s.state.snake_lock[side] || eye.plan.mode !== "zigzag") {
        stopPhase(side);
        continue;
      }
      if (phaseWorkers[side]) continue;
      const params = phaseSamplingPlan(eye.applied);
      const loop = new OpticalLock(eye.plan.profile.zigzag_row_duration_us + eye.plan.profile.zigzag_row_blank_us, clockDrift[side]);
      let { revision } = eye, editedNs = 0n;
      let seen: PhaseFrames = { frames: 0, lit: 0, spacingMs: null, matched: null, dropped: 0, restarts: 0 };
      const publish = (status: LockStatus, misaligned: number | null = null, fault: PictureFault | null = null) => {
        phaseFeedback[side] = { status, misaligned, fault, ...seen, offsetUs: offsetNs[side] / 1000 };
        s.telemetry({ snake_feedback: { ...phaseFeedback } });
      };
      if (!params) { publish("Check timing"); continue; }
      const source = params.stacked ? scanPipe(side) : nodeId.convert(t.leases[side].camera.serial);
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
        const current = () => phaseWorkers[side] === handle && eyes()?.[side] === eye;
        let stepping = false;
        /** The first frame whose whole pass was exposed at the offset flown and since the last edit. */
        const freshNs = () => firstPassNs(eye, editedNs, settledNs());
        const worker = createVisionWorker({ pipes: [input], params, meterName: id }, result => {
          if (!current()) return;
          const { misaligned, fault = null, deviceTimestamp, ...frames } = result.values as PhaseResult;
          seen = frames;
          // A step replays the program flown: an edit on its way would be undone.
          const due = misaligned !== undefined && !stepping && !settling() && BigInt(Math.round(deviceTimestamp)) >= freshNs();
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
            offsetNs[side] += delta;
            const anchorNs = anchorFor(side, eye.plan, eye.referenceNs);
            stepping = true;
            void playEye(side, eye.plan, eye.center, { phaseAnchorNs: anchorNs }, eye.plan.profile).then((played) => {
              if (!current()) return;
              if (played.refusal) {
                offsetNs[side] -= delta;
                stopPhase(side);
                publish("Refused");
                return;
              }
              eye.anchorNs = anchorNs;
              exposeEye(side, eye);
              stepping = false;
              publish(loop.state, misaligned, fault);
            }, (e) => {
              offsetNs[side] -= delta;
              stopPhase(side);
              publish("Refused");
              if (statusOf(e).kind !== "cancelled") report("mirror-link", side + " phase replan: " + errorLine(e), "warning");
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

  return {
    offsetNs, feedback: phaseFeedback, stop: stopPhase, sync: syncPhaseWorkers,
    /** The pictures of the last edit may show either setting. */
    edited: (side: Eye) => phaseWorkers[side]?.edited(),
    /** The scan ended: the next one learns anew. */
    reset() {
      offsetNs.L = offsetNs.R = 0;
      for (const side of EYES) clockDrift[side] = unknownDrift();
    },
  };
}

export type ScanLock = ReturnType<typeof createScanLock>;
