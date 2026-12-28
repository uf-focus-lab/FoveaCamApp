// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Views and readers hang on the pipe that exists; consumers leave before it does.
// spec: docs/spec/application/mirror-link.md#parts

import { pushHomography } from "core/Aravis";
import type { Point2d } from "core/Geometry";
import { EYES, type Eye } from "@lib/eyes";
import { nodeId } from "@lib/orchestrator/graph-contract";
import { errorLine } from "@lib/util/errors";
import { usToNs } from "@lib/util/time";
import type { CalibratedTriple } from "@orchestrator/calibration";
import { report } from "@orchestrator/diagnostics";
import type { ServerSession } from "@orchestrator/runtime";
import { hostNowNs } from "@orchestrator/time-align";
import type { PipeInput } from "@orchestrator/vision-worker-protocol";
import type { DecoderKind, mirrorLink } from "./contract";
import type { Decoders } from "./decoders";
import type { EyeRun } from "./eye-run";
import { foveaPipe, type EyeReader, type ScanNode } from "./graph";

/** `pattern` is what the pipe was built for; `unlink` ends its exposure records. */
type ScanPipe = { pipeId: string; node: ScanNode; pattern: string; unlink: () => void };

export interface WiringDeps {
  s: Pick<ServerSession<typeof mirrorLink>, "state" | "setState">;
  triple(): CalibratedTriple | null;
  /** The center pose the eyes stand at. */
  standingAngles(): { l: Point2d; r: Point2d };
  /** Applies the graph with the pipes, rectified eyes and readers held here; answers its nodes. */
  declare(): Record<string, { epoch: number } | undefined>;
  /** The reader's input in the graph; `moved` runs once its pipe was replaced. */
  inputOf(id: string, moved: () => void): PipeInput;
  /** Feeds the pipe each of the eye's fired exposures until the answer is called. */
  linkExposures(side: Eye, pipeId: string): () => void;
  /** What each eye flies, null while none does. */
  flown(): Record<Eye, Pick<EyeRun, "plan" | "applied">> | null;
  decoders(): Pick<Decoders, "built" | "decoderNodes" | "decoderEnabled" | "disposeDecoderEye" | "buildRingNode" | "disposeRingNode">;
  /** The optical lock's readers. */
  lock: { stop(side: Eye): void; sync(): void };
  /** Whether consumers may go back on a pipe: not once the visit closes. */
  attaching(): boolean;
}

/** The scan view the eye's plan asks for. */
export function wantedScanPipe({ plan: { profile }, applied: { periodUs, windows, batches } }: Pick<EyeRun, "plan" | "applied">): { node: ScanNode; pattern: string } | null {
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

export function createWiring({ s, triple, standingAngles, declare, inputOf, linkExposures, flown, decoders, lock, attaching }: WiringDeps) {
  const rectified = new Set<Eye>();
  const readers = new Map<string, EyeReader>();

  /** The input of the worker `id` on one eye's pipe, held until `closeReader`.
   *  `moved` runs once the pipe's node was replaced. */
  function openReader(id: string, reader: EyeReader, moved: () => void) {
    readers.set(id, reader);
    try {
      const { epoch } = declare()[reader.pipe]!;
      return { epoch, input: inputOf(id, moved) };
    } catch (e) {
      readers.delete(id);
      throw e;
    }
  }
  function closeReader(id: string): void {
    if (readers.delete(id)) declare();
  }

  let acquiring = false;

  /** Keeps both foveas' cameras acquiring, viewed or not: a camera nobody reads stops and
   *  answers no trigger. */
  function holdCameras(): void {
    if (acquiring) return;
    acquiring = true;
    try {
      declare();
    } catch (e) {
      acquiring = false;
      throw e;
    }
  }
  /** Runs `leave`, then `restore`, then lets the cameras go, each whatever came of the one before. */
  async function releaseCameras(restore: () => Promise<void>, leave: () => void = () => {}): Promise<void> {
    try {
      try {
        leave();
      } finally {
        await restore();
      }
    } finally {
      if (acquiring) {
        acquiring = false;
        try {
          declare();
        } catch (e) {
          report("mirror-link", `camera hold release failed: ${errorLine(e)}`, "warning");
        }
      }
    }
  }

  // -- scan-specific preview and decoder pipes ----------------------------
  const scanPipes: Partial<Record<Eye, ScanPipe>> = {};
  let previewPipeRevision = 0;

  /** Declares the eye's scan pipe and feeds it each of the eye's fired exposures. */
  function addScanPipe(t: CalibratedTriple, side: Eye, node: ScanNode, pattern: string): void {
    const pipeId = `${nodeId.convert(t.leases[side].camera.serial)}/${node.kind}/${++previewPipeRevision}`;
    const pipe: ScanPipe = scanPipes[side] = { pipeId, node, pattern, unlink: () => {} };
    try {
      declare();
      pipe.unlink = linkExposures(side, pipeId);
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

  /** Move views and decoders off the scan pipes, then retire them. */
  function retireScanPipes(): void {
    for (const side of EYES) lock.stop(side);
    if (!EYES.some(side => scanPipes[side])) return;
    const failures: string[] = [];
    const step = (what: string, fn: () => void): void => {
      try { fn(); } catch (e) { failures.push(`${what}: ${errorLine(e)}`); }
    };
    step("views", () => s.setState("scanPipes", { L: null, R: null }));
    const hadRing = decoders().built;
    if (hadRing) step("ring reader", decoders().disposeRingNode);
    for (const side of EYES) step(`${side} scan pipe retire`, () => dropScanPipe(side));
    if (hadRing && attaching()) step("ring reader", decoders().buildRingNode);
    if (failures.length)
      report("mirror-link", `scan pipe retire incomplete: ${failures.join("; ")}`, "warning");
  }

  /** Build, keep or rebuild each eye's scan pipe for its plan. */
  function syncScanPipes(): void {
    const t = triple(), eyes = flown();
    if (!t || !eyes) return;
    const changed: Eye[] = [];
    try {
      for (const side of EYES) {
        const previous = scanPipes[side], wanted = wantedScanPipe(eyes[side]);
        if (previous?.pattern === wanted?.pattern) continue;
        if (previous) {
          if (decoders().decoderNodes[side]?.pipeId === previous.pipeId) decoders().disposeDecoderEye(side);
          dropScanPipe(side);
        }
        if (wanted) {
          if (wanted.node.kind === "alternating" && decoders().decoderNodes[side]?.kind === "pixels") decoders().disposeDecoderEye(side);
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
    if (attaching() && decoders().decoderEnabled()) {
      for (const side of changed) {
        const node = decoders().decoderNodes[side];
        if (node && node.pipeId !== decoderSource(t, side, node.kind)) decoders().disposeDecoderEye(side);
      }
      decoders().buildRingNode();
    }
    for (const side of changed) lock.stop(side);
    lock.sync();
  }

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
    const t = triple();
    if (!t || !rectified.size) return;
    const a = standingAngles();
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
    const hadRing = decoders().built;
    const hadScanPipes = EYES.some(side => scanPipes[side]);
    if (hadRing) decoders().disposeRingNode();
    if (hadScanPipes) retireScanPipes();
    swap();
    let failure: unknown = null;
    if (hadScanPipes && triple() && attaching())
      try {
        syncScanPipes();
      } catch (e) {
        failure = e;
      }
    if (hadRing && attaching()) decoders().buildRingNode();
    return failure;
  }

  function publishRectifyPipes(): void {
    const t = triple();
    const pipe = (side: Eye) => (t && rectified.has(side) ? foveaPipe(t, rectified, side) : null);
    s.setState("rectifyPipes", { L: pipe("L"), R: pipe("R") });
  }

  /** Runs the rectify nodes the display profiles ask for and moves the
   *  consumers onto the fovea pipes that then exist; the views fall back
   *  before a node goes. Returns the scan-pipe rebuild's failure. */
  function syncRectify(): unknown {
    if (!triple()?.undistort || !rectifyAllowed) return null;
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

  return {
    rectified, readers, scanPipes, pushedH, openReader, closeReader, holdCameras, releaseCameras, decoderSource,
    get acquiring() { return acquiring; },
    syncScanPipes, retireScanPipes, syncRectify, pushNominalH,
    open() { rectifyAllowed = true; },
    close() { rectifyAllowed = false; },
    clearRectify() {
      rectified.clear();
      publishRectifyPipes();
    },
  };
}

export type Wiring = ReturnType<typeof createWiring>;
