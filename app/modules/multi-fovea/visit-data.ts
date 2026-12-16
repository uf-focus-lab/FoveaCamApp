// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { McapIndexedReader } from "@mcap/core";

export const mediaType = "application/x-ndjson";
export const partName = (index: number) => index === 0 ? "visits.jsonl" : `visits.${String(index + 1).padStart(6, "0")}.jsonl`;

export async function* visitAttachments(reader: McapIndexedReader) {
  let index = 0;
  for await (const entry of reader.readAttachments({ mediaType, validateCrcs: true })) {
    if (entry.name === partName(index)) {
      index++;
      yield entry.data;
    }
  }
  if (!index) throw new Error("No visit journal in recording");
}
