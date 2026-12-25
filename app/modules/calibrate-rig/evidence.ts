// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// A run's detector results as gzipped JSON lines, one gzip member per line, so
// that a run cut short is still readable.
// spec: docs/spec/application/calibrate-rig.md#evidence

import { mkdirSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import type { EvidenceLog } from "./capture-sequence";

export const EVIDENCE_FILE = "captures.jsonl.gz";
const pack = promisify(gzip);

export function createEvidenceLog(folder: string): EvidenceLog {
  mkdirSync(folder, { recursive: true });
  const path = join(folder, EVIDENCE_FILE);
  let bytes = 0, written: Promise<void> = Promise.resolve();
  return {
    path,
    get bytes() {
      return bytes;
    },
    write(line) {
      const packed = pack(JSON.stringify(line) + "\n");
      written = written.then(async () => {
        const member = await packed;
        await appendFile(path, member);
        bytes += member.length;
      });
      written.catch(() => {});
    },
    close: () => written,
  };
}
