// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Footprints from the per-frame telemetry extras of pre-4.0.0 recordings:
// {stream, seq, t, volt, angle, affine}.

import type { FrameFootprint, RecordingContainer, Vec2 } from "../motion-record.js";

export const TELEMETRY_TOPIC = "telemetry";

function vec(value: unknown): Vec2 | null {
  const v = value as Partial<Vec2> | null;
  return v && typeof v.x === "number" && typeof v.y === "number" ? { x: v.x, y: v.y } : null;
}

function matrix(value: unknown): number[] | null {
  return Array.isArray(value) && value.length >= 9 && value.slice(0, 9).every(Number.isFinite)
    ? value.slice(0, 9) as number[]
    : null;
}

export async function readTelemetryFootprints(container: RecordingContainer): Promise<FrameFootprint[]> {
  if (!container.channels.some(channel => channel.topic === TELEMETRY_TOPIC)) return [];
  const decoder = new TextDecoder();
  const out: FrameFootprint[] = [];
  for await (const { logTime, data } of container.readMessages(TELEMETRY_TOPIC)) {
    let doc: Record<string, unknown>;
    try {
      doc = JSON.parse(decoder.decode(data));
    } catch {
      continue;
    }
    if (typeof doc.stream !== "string" || !doc.stream) continue;
    const homography = matrix(doc.affine);
    const angle = vec(doc.angle);
    if (!homography && !angle) continue;
    out.push({
      stream: doc.stream, logTime, sequence: typeof doc.seq === "number" ? doc.seq : -1,
      homography, angle, path: [],
    });
  }
  return out.sort((a, b) => a.logTime < b.logTime ? -1 : a.logTime > b.logTime ? 1 : 0);
}
