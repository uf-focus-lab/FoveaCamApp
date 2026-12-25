// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { FramePayload } from "@lib/orchestrator/protocol.js";
import type { PaneSource } from "@lib/projection/descriptor.js";
import { surface, type FrameFeed } from "./client.js";
import { CHANNELS } from "./stages.js";

/** A copy of the frame a live feed shows, before any stage. */
export async function captureFeed(feed: FrameFeed | null | undefined): Promise<(FramePayload & { source?: PaneSource }) | null> {
  const snapshot = feed && (await surface.snapshot(feed.ring));
  if (!snapshot) return null;
  const { data, width, height, format, meta } = snapshot;
  return { data, shape: [height, width], channels: CHANNELS[format], meta, source: feed.source };
}
