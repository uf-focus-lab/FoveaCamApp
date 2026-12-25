// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { FramePayload } from "@lib/orchestrator/protocol.js";
import type { PaneSource } from "@lib/projection/descriptor.js";
import { surface, type FrameFeed } from "./client.js";
import { CHANNELS } from "./stages.js";

type Captured = FramePayload & { source?: PaneSource };

/** Copies of the frames these live feeds show, before any stage, read at one moment. */
export async function captureFeeds(feeds: readonly (FrameFeed | null | undefined)[]): Promise<(Captured | null)[]> {
  const shown = feeds.filter((feed) => !!feed);
  const snapshots = shown.length ? await surface.snapshot(shown.map(({ ring }) => ring)) : [];
  return feeds.map((feed) => {
    const snapshot = feed && snapshots[shown.indexOf(feed)];
    if (!snapshot) return null;
    const { data, width, height, format, meta } = snapshot;
    return { data, shape: [height, width], channels: CHANNELS[format], meta, source: feed.source };
  });
}

export const captureFeed = async (feed: FrameFeed | null | undefined): Promise<Captured | null> => (await captureFeeds([feed]))[0]!;
