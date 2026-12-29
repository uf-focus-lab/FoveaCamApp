// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// MirrorLink's chip decoders (spec §reader): OPTIONAL per-eye decoders
// (default OFF). Each enabled eye owns its own vision worker and
// latest-frame/credit pump over the view pipe — the scan pipes while they
// exist, else the rectify pipes, else the RAW convert pipes — with the pixel
// work further gated on the scan (an un-scanned frame holds no ring).

import type { CheckerDecoderOptions, CheckerReadout } from "@lib/checker-decoder";
import type { DecoderInspection } from "@lib/decoder-inspection";
import type { DecoderPsfFocus } from "@lib/decoder-psf";
import { DecoderEpoch } from "@lib/decoder-epoch";
import { EYES, type Eye } from "@lib/eyes";
import { makeMat } from "@lib/mat";
import { nodeId } from "@lib/orchestrator/graph-contract";
import type { RingReadout } from "@lib/ring-code";
import { errorLine } from "@lib/util/errors";
import type { CalibratedTriple } from "@orchestrator/calibration";
import { report } from "@orchestrator/diagnostics";
import type { CaptureAccessories } from "@orchestrator/accessories";
import type { ServerSession } from "@orchestrator/runtime";
import { createVisionWorker, type VisionWorkerHandle } from "@orchestrator/vision-worker-host";
import type { PipeInput, VisionResult } from "@orchestrator/vision-worker-protocol";
import type { Point2d } from "core/Geometry";
import type { createCheckerCollections } from "./checker-collections";
import { mirrorLink, type DecoderKind, type ScanTelemetry } from "./contract";
import { projectedDecoderAxis } from "./decoder-axis";
import type { EyeReader } from "./graph";
import { eyeScanPlan, planPath, type EyeScanPlan } from "./scan-program";

/** The parts of an eye's running scan the decoders read. */
type DecodedEye = { plan: EyeScanPlan; revision: number; center: Point2d; applied: { periodUs: number } };

export interface DecoderDeps {
  s: ServerSession<typeof mirrorLink>;
  /** Runs a worker's reader on one eye's pipe; `moved` tells it the pipe's node was replaced. */
  openReader(id: string, reader: EyeReader, moved: () => void): { input: PipeInput; epoch: number };
  closeReader(id: string): void;
  checkerCollections: ReturnType<typeof createCheckerCollections>;
  triple(): CalibratedTriple | null;
  run(): { eyes: Record<Eye, DecodedEye> } | null;
  scanActive(): boolean;
  /** The eye's published scan readout, while scanning. */
  scanReadout(side: Eye): ScanTelemetry | null;
  /** The eye's scan pipe subtracts its alternating exposures. */
  alternating(side: Eye): boolean;
  /** The eye's decoder input is its rectify pipe. */
  isRectified(side: Eye): boolean;
  /** The pipe the eye's decoder of `kind` reads. */
  source(t: CalibratedTriple, side: Eye, kind: DecoderKind): string;
}

export function createDecoders(deps: DecoderDeps) {
  const { s, checkerCollections, openReader, closeReader, triple, run, scanActive, scanReadout, alternating, isRectified, source } = deps;

  type DecoderNode = {
    kind: DecoderKind;
    pipeId: string;
    pipeEpoch: number;
    input: PipeInput;
    worker: VisionWorkerHandle;
    dispose(): void;
  };
  const decoderNodes: Partial<Record<Eye, DecoderNode>> = {};
  const checker: Record<Eye, CheckerReadout | null> = { L: null, R: null };
  const checkerContext: Partial<Record<Eye, { signature: string; id: string }>> = {};
  let nextCheckerContext = 0;
  let nextInspectionId = 0;
  const inspectionIds: Record<Eye, number | null> = { L: null, R: null };
  const inspections: Partial<Record<Eye, {
    frame: DecoderInspection;
    accessories: Promise<CaptureAccessories | null>;
  }>> = {};
  let decoderPsfVisible = false;
  const psfFocus: Record<Eye, DecoderPsfFocus | null> = { L: null, R: null };

  function decoderKind(side: Eye): DecoderKind | null {
    const options = s.state.decoder_eyes[side];
    return options.enabled ? options.kind === "checker" ? "checker" : "pixels" : null;
  }

  function checkerActive(side: Eye): boolean {
    return scanActive() && decoderKind(side) === "checker" && run()?.eyes[side].plan.mode === "sawtooth";
  }

  function checkerSignature(side: Eye): string {
    const node = decoderNodes[side];
    return JSON.stringify({
      scan: run()?.eyes[side].revision, active: checkerActive(side),
      pipe: node?.pipeId, epoch: node?.pipeEpoch,
    });
  }

  function clearChecker(side: Eye): void {
    checker[side] = null;
    checkerCollections.cancel(side);
    s.telemetry({ checker: { ...checker } });
  }

  const axisCache: Partial<Record<Eye, {
    plan: EyeScanPlan;
    center: Point2d;
    rectified: boolean;
    width: number;
    height: number;
    axes: { primary: Point2d } | undefined;
  }>> = {};
  /** The sawtooth's sweep direction in the decoder's image, from its path
   *  projected through the nominal pose. */
  function linearDecoderAxes(side: Eye, spec?: PipeInput): { primary: Point2d } | undefined {
    const t = triple();
    const eye = run()?.eyes[side];
    if (!t?.undistort || !spec || !eye || eye.plan.mode !== "sawtooth") return;
    const rectified = isRectified(side);
    const { width, height } = spec;
    const cached = axisCache[side];
    if (cached?.plan === eye.plan && cached.center === eye.center && cached.rectified === rectified && cached.width === width && cached.height === height)
      return cached.axes;
    const modelOrigin = { x: width / 2, y: height / 2 };
    const nominal = eye.center;
    const center = t.conv.A2P.C(nominal, false);
    const points = planPath(eye.plan, 24).offsets.map(o => {
      const ideal = t.conv.A2P.C({ x: nominal.x + o.x, y: nominal.y + o.y }, false);
      return { x: modelOrigin.x + ideal.x - center.x, y: modelOrigin.y + ideal.y - center.y };
    });
    const matrix = rectified ? undefined : Array.from(t.conv.A2H[side](nominal) as unknown as Float64Array);
    const axis = projectedDecoderAxis(points, modelOrigin, matrix);
    const axes = axis ? { primary: axis } : undefined;
    axisCache[side] = { plan: eye.plan, center: eye.center, rectified, width, height, axes };
    return axes;
  }

  function checkerParams(side: Eye): Record<string, unknown> {
    const signature = checkerSignature(side);
    let context = checkerContext[side];
    if (context?.signature !== signature) {
      clearChecker(side);
      context = checkerContext[side] = { signature, id: `${side}-${++nextCheckerContext}` };
    }
    const axes = linearDecoderAxes(side, decoderNodes[side]?.input);
    const options: CheckerDecoderOptions & { enabled: boolean } = {
      contextId: context.id,
      enabled: checkerActive(side),
      ...(axes ? { trajectory: { scanAxis: axes.primary } } : {}),
    };
    return { kind: "mirror-checker", enabled: options.enabled, psf: decoderPsfVisible, psfFocus: { ...psfFocus }, roles: { [side]: options } };
  }

  function onCheckerResult(result: VisionResult, side: Eye): void {
    const value = result.values[side] as CheckerReadout | undefined;
    if (!checkerActive(side) || !value || value.source.contextId !== checkerContext[side]?.id) return;
    checker[side] = value;
    s.telemetry({ checker: { ...checker } });
  }
  let ringNode: { dispose(): void } | null = null;
  const ring: { L: RingReadout | null; R: RingReadout | null } = {
    L: null,
    R: null,
  };

  /** Carry the last SUCCESSFUL read through failures so the decoded value
   *  stays on screen while frames drop (spec ring-code.md §error recovery). */
  function mergeReadout(side: Eye, next: RingReadout): RingReadout {
    if (next.ok) return next;
    const prev = ring[side];
    const last = prev?.ok
      ? { text: prev.text ?? "", hex: prev.hex ?? "" }
      : prev?.last;
    return last ? { ...next, last } : next;
  }

  function onRingResult(r: VisionResult, owner:Eye): void {
    if (!scanActive()) return;
    // The per-eye debug strips (spec §ring-views) ride the session frame
    // channels; the worker only emits them while a histogram is on screen.
    for (const f of r.frames) {
      const side = f.name.endsWith("-R") ? "R" : "L";
      if(side!==owner||!currentDecoderResult(side,r.values[side] as RingReadout|undefined))continue;
      s.frame(
        side === "R" ? "ring-R" : "ring-L",
        makeMat(new Uint8Array(f.buffer), [f.height, f.width], f.channels),
      );
    }
    let changed = false;
    for (const side of EYES) {
      const value = r.values[side] as RingReadout | undefined;
      if (side!==owner||!currentDecoderResult(side,value)) continue;
      ring[side] = mergeReadout(side, value!);
      changed = true;
    }
    if (changed) s.telemetry({ ring: { L: ring.L, R: ring.R } });
  }

  /** The reader only runs while the scan does, and only builds debug strips
   *  while a histogram stage is selected; no node ⇒ nothing to push. */
  const decoderEpoch = new DecoderEpoch();
  const decoderModes: Record<Eye,string>={L:"ring",R:"ring"};
  function currentDecoderResult(side:Eye,value:RingReadout|undefined):boolean {
    const profile = run()?.eyes[side].plan.profile ?? s.state.scan_profiles[side];
    return profile.scan_mode !== "zigzag" && decoderKind(side) === "pixels" && decoderEpoch.accepts(side,value,decoderModes[side]);
  }
  function decoderParams(): Record<string, unknown> {
    const profiles = Object.fromEntries(EYES.map(side => [side, run()?.eyes[side].plan.profile ?? s.state.scan_profiles[side]]));
    let changed=false;
    const roles=Object.fromEntries(EYES.map(side => {
      const profile=profiles[side], mode=scanReadout(side)?.mode ?? profile.scan_mode;
      const options=s.state.decoder_eyes[side];
      const unsupported = mode === "zigzag";
      const enabled = decoderKind(side) === "pixels";
      const scanMode=mode === "ellipse" || mode === "zigzag" ? "ring" : mode;
      decoderModes[side]=scanMode;
      const algorithm = mode === "ellipse" ? undefined : options.algorithm ?? "adaptive";
      const packetPlugin = mode === "ellipse" && options.view === "segments" ? "mirror-link" : undefined;
      if(decoderEpoch.update(side,JSON.stringify({profile,enabled:scanActive()&&enabled,packetPlugin,algorithm}))){ring[side]=null;changed=true;}
      if (unsupported && scanActive() && enabled) {
        ring[side] = { ok: false, circle: null, grid: { status: "unresolved", rows: [], quality: 0,
          reason: "Zigzag scans do not support chip decoding." } };
        changed = true;
      }
      const axes = linearDecoderAxes(side, decoderNodes[side]?.input);
      return [side, {
        enabled: scanActive() && enabled && !unsupported,
        debug: mode === "ellipse" && options.view !== "off" && !unsupported,
        scanMode, packetPlugin, algorithm, alternating: alternating(side), profileRevision: decoderEpoch.revision(side), profile,
        alternatingPeriodNs: alternating(side) && algorithm === "adaptive"
          ? (run()?.eyes[side].applied.periodUs ?? eyeScanPlan(profile).periodUs) * 1000 : undefined,
        linearAxis: axes?.primary,
      }];
    }));
    if(changed)s.telemetry({ring:{L:ring.L,R:ring.R}});
    return { enabled: scanActive(), roles };
  }
  function decoderEnabled(): boolean { return EYES.some(side=>s.state.decoder_eyes[side].enabled); }
  function pushRingEnabled(): void {
    const params=decoderParams();
    const roles=params.roles as Record<string,unknown>;
    const failures:unknown[]=[];
    for (const side of EYES) {
      const node = decoderNodes[side];
      try {
        node?.worker.sendParams(node.kind === "checker" ? checkerParams(side) : { ...params, roles: { [side]: roles[side] } });
      } catch (e) { failures.push(e); }
    }
    if(failures.length)throw failures[0];
  }
  function syncDecoderNode(): void {
    const t = triple();
    for (const side of EYES) {
      const node = decoderNodes[side];
      if (node && (node.kind !== decoderKind(side) ||
          (t && node.pipeId !== source(t, side, node.kind)))) disposeDecoderEye(side);
    }
    if(decoderEnabled()) buildRingNode(); else disposeRingNode();
    for(const side of EYES) if(!s.state.decoder_eyes[side].enabled) ring[side]=null;
    s.telemetry({ring:{L:ring.L,R:ring.R}});
    pushRingEnabled();
  }

  /** Drop the published readouts. The annotations assert a decode of THIS
   *  frame; once the scan stops, the frames are free-running and un-scanned,
   *  so keeping the last one on screen would be a lie. */
  function resetRingTelemetry(): void {
    if (!ring.L && !ring.R) return;
    ring.L = ring.R = null;
    s.telemetry({ ring: { L: null, R: null } });
  }

  /** The scan ended: the decoders stand down, whichever of the two fails. */
  function scanEnded(): void {
    for (const [what, fn] of [["ring enable", pushRingEnabled], ["ring readout reset", resetRingTelemetry]] as const)
      try { fn(); } catch (e) { report("mirror-link", `scan stop: ${what} failed: ${errorLine(e)}`, "warning"); }
  }

  /** Each enabled eye owns its selected view pipe, worker and profiler row.
   * Consumer disposal always precedes source retirement. */
  function disposeDecoderEye(side:Eye): void {
    const node=decoderNodes[side];
    if (node?.kind === "checker") {
      delete checkerContext[side];
      clearChecker(side);
    }
    delete decoderNodes[side];
    decoderEpoch.invalidate(side);
    ring[side]=null;
    try {node?.dispose();} finally {
      if(!EYES.some(s=>decoderNodes[s]))ringNode=null;
      s.telemetry({ring:{L:ring.L,R:ring.R}});
    }
  }

  function buildRingNode(): void {
    const t=triple();
    if(!t)return;
    const created:Eye[]=[];
    try {for(const side of EYES){
      const kind = decoderKind(side);
      if (!kind || decoderNodes[side]) continue;
      const graphKind = kind === "checker" ? "checker-decoder" : "chip-decoder";
      const node=`${nodeId.win("mirror-link",graphKind)}/${side}`;
      const pipeId = source(t, side, kind);
      const { input, epoch } = openReader(node, { kind: graphKind, eye: side, pipe: pipeId }, () => {
        if (decoderNodes[side]?.input !== input) return;
        disposeDecoderEye(side);
        buildRingNode();
      });
      try {
        const params = decoderParams(), roles = params.roles as Record<string, unknown>;
        const initial = kind === "checker" ? { kind: "mirror-checker", enabled: false } : { kind: "ring", ...params, roles: { [side]: roles[side] } };
        const worker = createVisionWorker({ pipes: [input], params: initial, meterName: node },
          result => kind === "checker" ? onCheckerResult(result, side) : onRingResult(result, side));
        decoderNodes[side] = { kind, pipeId, pipeEpoch: epoch, input, worker, dispose() {
          try { worker.terminate(); } finally { closeReader(node); }
        }};
      } catch(e) {
        closeReader(node);
        throw e;
      }
      // Ownership has transferred to the decoder. If initialization fails
      // from here on, only the outer rollback should tear down the worker.
      created.push(side);
      ringNode = { dispose: disposeRingNode };
      const { worker } = decoderNodes[side]!;
      if (kind === "checker") worker.sendParams(checkerParams(side));
      else if (scanActive()) {
        const next = decoderParams();
        worker.sendParams({ ...next, roles: { [side]: (next.roles as Record<string, unknown>)[side] } });
      }
    }} catch(e) {
      // A failed initial build cannot leave the first eye attached while
      // activation is refusing. A pre-existing healthy peer is not touched.
      for(const side of created)try{disposeDecoderEye(side);}catch(cleanup){report("mirror-link",`decoder cleanup failed: ${errorLine(cleanup)}`,"error");}
      throw e;
    }
  }

  function disposeRingNode(): void {
    const failures:unknown[]=[];
    for(const side of EYES)try {disposeDecoderEye(side);}catch(e){failures.push(e);}
    ringNode=null;
    if(failures.length)throw failures[0];
  }

  return {
    decoderNodes, checker, checkerContext, inspectionIds, inspections, psfFocus, ring,
    /** The PSF overlay is on screen. */
    get psfVisible(): boolean {
      return decoderPsfVisible;
    },
    set psfVisible(visible: boolean) {
      decoderPsfVisible = visible;
    },
    /** At least one eye's decoder is built. */
    get built(): boolean {
      return ringNode !== null;
    },
    nextInspectionId: (): number => ++nextInspectionId,
    decoderKind, checkerActive, checkerSignature, linearDecoderAxes, decoderEnabled, pushRingEnabled,
    syncDecoderNode, scanEnded, disposeDecoderEye, buildRingNode, disposeRingNode,
  };
}

export type Decoders = ReturnType<typeof createDecoders>;
