// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Recordings made before protocol 4.0.0: target tracks are rebuilt from the
// embedded multi-fovea visit journal.

import { VisitTrackResolver, visitAttachment } from "./visit-tracks.js";
import type { MotionRecord, RecordingContainer } from "../motion-record.js";

function journalOrder(a: string, b: string) {
  return a === "visits.jsonl" ? -1 : b === "visits.jsonl" ? 1 : a.localeCompare(b);
}

export async function readLegacyRecording(container: RecordingContainer): Promise<MotionRecord> {
  const names = [...new Set(container.attachmentNames.filter(name => visitAttachment.test(name)))].sort(journalOrder);
  if (!names.length) return { tracks: [], exposures: [] };
  const resolver = new VisitTrackResolver();
  for (const name of names)
    for (const part of await container.readAttachment(name)) resolver.addPart(part);
  const record = resolver.resolve(container.channels);
  resolver.applyBounds(record.tracks, container.startNs, container.endNs);
  return record;
}
