// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { onScopeDispose, shallowReactive, watch } from "vue";
import { nodeId } from "@lib/orchestrator/graph-contract";
import { usePipeHeld, type FrameFeed, type Session } from "@lib/orchestrator/client";
import type { Eye } from "@lib/eyes";
import { surface } from "@lib/surface/client";
import type { MultiFoveaContract } from "./contract";
import { TargetFrames } from "./frame-routing";
import { useStereoAdjustment } from "./stereo-adjust";

/** Frames a camera may be ahead of its exposure records. */
const KEEP = 8;

type Still = ReturnType<typeof surface.openStill> & { feed: FrameFeed };

export function useTargetFrames(session: Session<MultiFoveaContract>, focus?: () => string | null | undefined,
                                steering?: () => string | null | undefined) {
  const stills = new Map<string, Still>();
  const close = (key: string) => {
    stills.get(key)?.close();
    stills.delete(key);
  };
  onScopeDispose(() => [...stills.keys()].forEach(close));

  /** The tile's picture source; the feed is a new object only with another frame size. */
  function still(key: string, width: number, height: number): Still {
    const old = stills.get(key);
    const [oldHeight, oldWidth] = old?.feed.shape ?? [];
    if (old && oldWidth === width && oldHeight === height) return old;
    const opened = old ?? surface.openStill();
    const next = { ...opened, feed: { ring: opened.source, shape: [height, width] as const, channels: 4 } };
    stills.set(key, next);
    return next;
  }

  const adjustment = focus ? undefined : useStereoAdjustment(session);
  const frames = new TargetFrames(shallowReactive(new Map()), focus, adjustment?.stereo, steering,
    focus ? undefined : observation => { void session.call("observeGain", observation).catch(() => {}); },
    adjustment?.object, close);
  const { state, telemetry } = session;
  watch(() => telemetry.rolling, status => frames.sync(status), { immediate: true, flush: "sync" });

  const mosaicOf = (eye: Eye) => telemetry.rawFoveaPreview?.[eye];
  for (const eye of ["L", "R"] as const) {
    usePipeHeld(() => {
      const serial = state.serials[eye];
      const { phase } = telemetry.rolling;
      const previews = telemetry.rawFoveaPreview;
      return serial && previews && (phase === "starting" || phase === "running")
        ? previews[eye]?.pipeId ?? nodeId.convert(serial) : null;
    }, { keep: KEEP, mosaic: () => mosaicOf(eye) }, (held, width, height, meta, mosaic) => {
      frames.receive(eye, meta, {
        mosaic,
        show(key, seq, develop) {
          const { source, feed } = still(key, width, height);
          held.pick(seq, source, mosaic ? develop : undefined);
          return feed;
        },
        level: (seq, black) => held.level(seq, black),
        raster: (seq, develop) => held.pixels(seq).then(pixels => pixels && { ...pixels, ...(mosaic && { develop }) }),
      }, telemetry.foveaBlackPct?.[eye]);
    });
  }
  return frames;
}
