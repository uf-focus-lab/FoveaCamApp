// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { onScopeDispose, shallowReactive, watch } from "vue";
import { nodeId } from "@lib/orchestrator/graph-contract";
import { usePipeFrame, type Session, type StreamPayload } from "@lib/orchestrator/client";
import type { MultiFoveaContract } from "./contract";
import { TargetFrames } from "./frame-routing";
import { RawGainPreview } from "./raw-gain";
import { useStereoAdjustment } from "./stereo-adjust";

export function useTargetFrames(session: Session<MultiFoveaContract>, focus?: () => string | null | undefined,
                                steering?: () => string | null | undefined,
                                center?: () => StreamPayload | null | undefined) {
  const decoders: Partial<Record<"L" | "R", RawGainPreview>> = {};
  onScopeDispose(() => { for (const decoder of Object.values(decoders)) decoder.close(); });
  const adjustment = focus ? undefined : useStereoAdjustment(session, center);
  const frames = new TargetFrames(shallowReactive(new Map()), focus,
    adjustment?.stereo, steering,
    focus ? undefined : observation => { void session.call("observeGain", observation).catch(() => {}); },
    (eye, id, input, done) => (decoders[eye] ??= new RawGainPreview()).submit(id, input, done), adjustment?.object);
  const { state, telemetry } = session;
  watch(() => telemetry.rolling, status => frames.sync(status), { immediate: true, flush: "sync" });
  for (const eye of ["L", "R"] as const) {
    const pipe = usePipeFrame(() => {
      const serial = state.serials[eye];
      const { phase } = telemetry.rolling;
      const previews = telemetry.rawFoveaPreview;
      return serial && previews && (phase === "starting" || phase === "running")
        ? previews[eye]?.pipeId ?? nodeId.convert(serial) : null;
    });
    watch(pipe, image => { if (image) frames.receive(eye, image, telemetry.rawFoveaPreview?.[eye], telemetry.foveaBlackPct?.[eye]); }, { flush: "sync" });
  }
  return frames;
}
