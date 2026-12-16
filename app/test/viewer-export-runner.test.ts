// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { chmod, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ExportRunner } from "@src/viewer/export/runner";
import type { ExportOverview, ExportRequest } from "@src/viewer/export/types";
import type { FoveaSource } from "@src/viewer/source";

const WIDTH = 8, HEIGHT = 8, FRAMES = 20_000;
let dir: string;

beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "fovea-export-test-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

async function fakeFfmpeg(body: string): Promise<string> {
  const path = join(dir, "ffmpeg");
  await writeFile(path, `#!/bin/sh\n${body}\n`);
  await chmod(path, 0o755);
  return path;
}

function source(firstFrameDelayMs = 0): FoveaSource {
  const topic = "center";
  return {
    channels: [{ id: 1, topic, messageEncoding: "x-fovea-raw",
      metadata: { dtype: "U8", shape: JSON.stringify([HEIGHT, WIDTH]), channels: "1", pixelFormat: "Mono8" } }],
    async *messages() {
      await new Promise(resolve => setTimeout(resolve, firstFrameDelayMs));
      for (let i = 0; i < FRAMES; i++) yield { channelId: 1, logTime: BigInt(i * 1e6), data: new Uint8Array(WIDTH * HEIGHT) };
    },
    messageCounts: async () => new Map([[topic, FRAMES]]),
    channelSpans: async () => new Map(),
  } as unknown as FoveaSource;
}

function run(ffmpegPath: string, outputPath: string, firstFrameDelayMs = 0): Promise<ExportOverview> {
  return new Promise((resolve) => {
    const runner = new ExportRunner({
      source: source(firstFrameDelayMs),
      decoderFor: async () => (bytes) => Object.assign(bytes, { shape: [HEIGHT, WIDTH], channels: 1 }) as never,
      ffmpegPath,
      calibration: null,
      onUpdate: (overview) => { if (overview.jobs.some(j => j.state === "done" || j.state === "failed")) resolve(overview); },
    });
    runner.start({ channel: "center", codec: "prores", profile: "422", pixfmt: "yuv422p10le", fps: 30, normalize: "as-is",
      undistort: false, alpha: false, outputPath } as ExportRequest);
  });
}

it.each([0, 300])("fails, instead of hanging, when ffmpeg exits while frames are fed %i ms late", async (delayMs) => {
  const output = join(dir, "out.mp4");
  const ffmpeg = await fakeFfmpeg(`echo partial > "${output}"; head -c 1000 >/dev/null; echo broken >&2; exit 3`);
  const overview = await run(ffmpeg, output, delayMs);
  expect(overview.jobs[0]).toMatchObject({ state: "failed", error: expect.stringMatching(/code 3.*broken/s) });
  await expect(stat(output)).rejects.toThrow();
}, 5_000);

it("keeps the output of a successful export", async () => {
  const output = join(dir, "out.mp4");
  const ffmpeg = await fakeFfmpeg(`cat >/dev/null; echo done > "${output}"`);
  const overview = await run(ffmpeg, output);
  expect(overview.jobs[0]?.state).toBe("done");
  await expect(stat(output)).resolves.toBeTruthy();
}, 10_000);

it("leaves an existing file alone when the job fails before ffmpeg starts", async () => {
  const output = join(dir, "out.mp4");
  await writeFile(output, "previous");
  const overview = await new Promise<ExportOverview>((resolve) => {
    const runner = new ExportRunner({
      source: source(),
      decoderFor: async () => { throw new Error("no decoder"); },
      ffmpegPath: join(dir, "missing-ffmpeg"),
      calibration: null,
      onUpdate: (o) => { if (o.jobs.some(j => j.state === "failed")) resolve(o); },
    });
    runner.start({ channel: "center", codec: "prores", profile: "422", pixfmt: "yuv422p10le", fps: 30, normalize: "as-is",
      undistort: false, alpha: false, outputPath: output } as ExportRequest);
  });
  expect(overview.jobs[0]?.error).toMatch(/no decoder/);
  await expect(stat(output)).resolves.toBeTruthy();
});
