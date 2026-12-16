// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { cp, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { CheckerCapture } from "@lib/checker-decoder";
import { captureJsonReplacer } from "@lib/capture-preview";
import type { Serializable } from "@lib/orchestrator/protocol";
import type { CaptureAttachment } from "@orchestrator/capture-helper";
import { report } from "@orchestrator/diagnostics";
import type { CaptureTelemetryResource } from "@orchestrator/external-telemetry";
import { writeFramePng } from "@orchestrator/frame-png";
import { MAX_CHECKER_SAMPLES } from "./contract";

type Eye = "L" | "R";
type CheckerCollectionFrame = CheckerCapture & {
  externalTelemetry?: CaptureTelemetryResource["snapshot"];
};
const MAX_SPOOL_BYTES = 1024 * 1024 * 1024;

export type CheckerCollectionProgress = { count: number; total: number };
export type CheckerCollectionSource = {
  side: Eye;
  count: number;
  afterSeq?: string;
  unavailable?: string;
  metadata: Serializable;
  current(): boolean;
  sample(): Promise<CheckerCollectionFrame | null>;
};

type Bundle = { directory: string; bytes: number; refs: number };
type CollectionSummary = { side: Eye; count: number; requested: number; error?: string };

/** Attachments are owned by a capture or an active copy of that capture. */
export function createCheckerCollections(
  publish: (progress: Record<Eye, CheckerCollectionProgress | null>) => void,
  spoolDirectory = process.env.FOVEA_CHECKER_SPOOL ?? tmpdir(),
) {
  const runs: Partial<Record<Eye, AbortController>> = {};
  const progress: Record<Eye, CheckerCollectionProgress | null> = { L: null, R: null };
  const retiring = new Set<Promise<void>>();
  let active: Promise<CaptureAttachment | null> | null = null;
  let spoolBytes = 0;
  let closing = false;

  function release(bundle: Bundle): void {
    if (--bundle.refs !== 0) return;
    const task = rm(bundle.directory, { recursive: true, force: true }).then(() => {
      spoolBytes -= bundle.bytes;
    }, error => {
      report("mirror-link", `Checker capture spool cleanup failed: ${String(error)}`, "warning");
    }).finally(() => retiring.delete(task));
    retiring.add(task);
  }

  function reserveBytes(bundle: Bundle, bytes: number): void {
    if (spoolBytes + bytes > MAX_SPOOL_BYTES) throw new Error("Checker capture storage limit reached");
    spoolBytes += bytes;
    bundle.bytes += bytes;
  }

  async function collect(bundle: Bundle, options: CheckerCollectionSource, cancellation?: AbortSignal): Promise<CollectionSummary> {
    const { side, count, metadata, current, sample } = options;
    const localSignal = (runs[side] = new AbortController()).signal;
    const signal = cancellation ? AbortSignal.any([localSignal, cancellation]) : localSignal;
    const directory = join(bundle.directory, `checker-${side}`);
    await mkdir(directory);
    const frames: string[] = [];
    const createdAt = new Date().toISOString();
    const expires = Date.now() + Math.max(10_000, count * 1300);
    let lastSeq = BigInt(options.afterSeq ?? 0);
    let lastTimestamp: string | undefined;
    let failure = options.unavailable;
    if (!failure) {
      progress[side] = { count: 0, total: count };
      publish({ ...progress });
    }

    async function addFrame(next: CheckerCollectionFrame): Promise<void> {
      const { width, height } = next.readout.source;
      const name = String(frames.length + 1).padStart(2, "0");
      const pixels = `${name}.png`;
      const frame = `${name}.json`;
      const { selected: _selected, psf: _psf, ...readout } = next.readout;
      const pngPath = join(directory, pixels);
      const framePath = join(directory, frame);
      try {
        const encoding = await writeFramePng(pngPath, next.pixels, width, height, next.channels, 16);
        const json = JSON.stringify({
          pixels, width, height, channels: next.channels, ...encoding,
          source_significant_bits: next.sourceSignificantBits,
          source_system_timestamp_ns: next.systemTimestampExact,
          readout,
          ...(next.externalTelemetry ? { externalTelemetry: next.externalTelemetry } : {}),
        }, captureJsonReplacer, 2);
        reserveBytes(bundle, (await stat(pngPath)).size + Buffer.byteLength(json));
        await writeFile(framePath, json);
      } catch (error) {
        await Promise.all([rm(pngPath, { force: true }), rm(framePath, { force: true })]);
        throw error;
      }
      frames.push(frame);
      progress[side] = { count: frames.length, total: count };
      publish({ ...progress });
    }

    try {
      while (!failure && frames.length < count) {
        if (signal.aborted || !current()) throw new Error("Checker source or settings changed");
        if (Date.now() > expires) throw new Error(`Timed out after ${frames.length} of ${count} detected frames`);
        const next = await sample();
        if (signal.aborted || !current()) throw new Error("Checker source or settings changed");
        if (next?.readout.ok && next.role === side) {
          const { seqExact, seq, deviceTimestampExact } = next.readout.source;
          const sequence = BigInt(seqExact ?? seq);
          if (sequence > lastSeq && (!deviceTimestampExact || deviceTimestampExact !== lastTimestamp)) {
            lastSeq = sequence;
            lastTimestamp = deviceTimestampExact;
            await addFrame(next);
          }
        }
        if (frames.length < count) await delay(55, undefined, { signal });
      }
    } catch (error) {
      failure = signal.aborted ? "Checker source or settings changed" :
        error instanceof Error ? error.message : String(error);
      report("mirror-link", `Checker ${side}: ${failure}`, "warning");
    }
    const summary: CollectionSummary = { side, count: frames.length, requested: count, ...(failure && { error: failure }) };
    const json = JSON.stringify({ schema: 2, ...summary, createdAt, frames, context: metadata }, captureJsonReplacer, 2);
    reserveBytes(bundle, Buffer.byteLength(json));
    await writeFile(join(directory, "collection.json"), json);
    return summary;
  }

  async function makeBundle(sources: CheckerCollectionSource[], signal?: AbortSignal): Promise<CaptureAttachment> {
    const directory = await mkdtemp(join(spoolDirectory, "foveacam-checker-"));
    const bundle: Bundle = { directory, bytes: 0, refs: 1 };
    const folders = sources.map(({ side }) => `checker-${side}`);
    try {
      signal?.throwIfAborted();
      const summaries = await Promise.allSettled(sources.map(options => collect(bundle, options, signal).finally(() => {
        delete runs[options.side];
        progress[options.side] = null;
        publish({ ...progress });
      })));
      signal?.throwIfAborted();
      // Await both eyes before retiring their shared directory.
      const manifest: Record<string, Serializable> = {};
      for (let i = 0; i < summaries.length; i++) {
        const summary = summaries[i];
        if (summary.status === "rejected") throw summary.reason;
        manifest[folders[i]] = summary.value;
      }
      let released = false;
      return {
        manifest,
        png16: true,
        async save(path) {
          if (released) throw new Error("Checker capture expired");
          bundle.refs++;
          try {
            // Copy the capture's immutable samples even if the preview is replaced.
            await mkdir(path, { recursive: true });
            for (const folder of folders) {
              await cp(join(directory, folder), join(path, folder), { recursive: true });
            }
          } finally {
            release(bundle);
          }
        },
        release() {
          if (released) return;
          released = true;
          release(bundle);
        },
      };
    } catch (error) {
      release(bundle);
      throw error;
    }
  }

  async function cancelActive(): Promise<void> {
    for (const run of Object.values(runs)) run.abort();
    await active?.catch(() => {});
  }

  return {
    async collect(sources: CheckerCollectionSource[], signal?: AbortSignal): Promise<CaptureAttachment | null> {
      if (!sources.length) return null;
      signal?.throwIfAborted();
      if (closing || active) throw new Error("Checker capture is already in progress");
      if (new Set(sources.map(source => source.side)).size !== sources.length ||
          sources.some(({ count }) => !Number.isInteger(count) || count < 1 || count > MAX_CHECKER_SAMPLES))
        throw new Error("Invalid Checker collection plan");
      active = makeBundle(sources, signal);
      try {
        return await active;
      } finally {
        active = null;
      }
    },
    cancelActive,
    cancel(side: Eye): void {
      runs[side]?.abort();
    },
    async close(): Promise<void> {
      closing = true;
      await cancelActive();
      await Promise.allSettled(retiring);
    },
  };
}
