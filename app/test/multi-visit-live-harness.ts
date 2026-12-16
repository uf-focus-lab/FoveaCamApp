// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import assert from "node:assert/strict";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Aravis, Pipe } from "core";
import type { Camera } from "core/Aravis";
import type { Controller } from "@orchestrator/controller";
import { controllerNode } from "@orchestrator/controller-node";
import { asBroker } from "@orchestrator/pipe-session";
import { advertiseCameraPipe, retireCameraPipe, type RegistryPipeSeam, type CameraLease } from "@orchestrator/registry";
import { idleRolling } from "@modules/multi-fovea/contract";
import { RollingSession } from "@modules/multi-fovea/planner/live";
import { rigTargets } from "@modules/multi-fovea/planner/defaults";
import { type compileRigProof } from "./helpers/multi-rig-proof";
import { VisitJournal } from "@modules/multi-fovea/planner/journal";
import { createRigRecording, verifyRollingRecording } from "./helpers/visit-recording";

export async function runLiveHarness(
  controller: Controller,
  cams: Record<"L" | "C" | "R", Camera>,
  proof: ReturnType<typeof compileRigProof>,
  journal: VisitJournal,
  dir: string,
  calibration: Record<string, unknown>,
) {
  const base = join(dir, "live");
  let recorder!: ReturnType<typeof createRigRecording>;
  const broker = asBroker(Pipe);
  const preview: RegistryPipeSeam = {
    advertise: spec => broker.advertise(spec),
    attach: (camera, id) => void Aravis.attachBrick("convert", id, { camera }),
    detach: id => void Aravis.detachBrick(id),
    unadvertise: id => broker.drop(id),
  };
  const pipes: string[] = [];
  const lease = (camera: Camera): CameraLease => ({
    camera, reconfigure: async fn => { await fn(); }, release() {},
  });
  let state = idleRolling();
  let previewsHeld = false;
  controllerNode().bindController(controller);
  const session = new RollingSession({
    controller: () => controller,
    leases: { L: lease(cams.L), R: lease(cams.R) },
    A2V: proof.rig.motion.A2V, baselineMm: proof.rig.motion.baselineMm,
    busy: () => null,
    async acquirePreviews() { previewsHeld = true; },
    releasePreviews() { previewsHeld = false; },
    recording(metadata) {
      const source = new VisitJournal({ source: "rolling", metadata: {
        ...metadata, calibration, center: cams.C.serial, harness: journal.runId,
      } });
      recorder = createRigRecording(cams, source);
      return source;
    },
    async finishRecording() { if (recorder.active) await recorder.stop(); },
    publish(status) { state = status; },
  });
  try {
    for (const camera of Object.values(cams)) {
      const id = advertiseCameraPipe(preview, camera);
      pipes.push(id);
      broker.connect(id);
    }
    await sleep(200);
    assert.deepEqual(await session.start(rigTargets()), { ok: true });
    assert(previewsHeld);
    assert(await recorder.start(base));
    assert.deepEqual(session.update(rigTargets(8_000)), { ok: true });
    const deadline = performance.now() + 3_000;
    while (state.phase === "running" && state.passes < 5 && performance.now() < deadline)
      await sleep(5);
    assert.equal(state.phase, "running", state.error ?? undefined);
    assert(state.passes >= 5);
    assert.equal(state.skipped, 0);
    assert(await recorder.stop());
    assert.deepEqual(await session.stop(), { ok: true });
    assert.equal(session.phase, "idle");
    assert(!previewsHeld);
    console.log("Live rolling session", state.visits, await verifyRollingRecording(base, { partial: true }));
  } finally {
    await session.dispose();
    if (recorder?.active) await recorder.stop();
    for (const id of pipes.reverse()) {
      broker.disconnect(id);
      retireCameraPipe(preview, id);
    }
  }
}
