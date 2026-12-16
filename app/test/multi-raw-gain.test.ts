// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { it, expect, vi } from "vitest";
import { renderBayerRG12p } from "@modules/multi-fovea/raw-gain-kernel";

function mosaic(r: number, g: number, b: number) {
  const data = new Uint8Array(24);
  for (let i = 0; i < 8; i++) {
    const [a, c] = i % 4 < 2 ? [r, g] : [g, b];
    data.set([a, (a >> 8) | (c << 4), c >> 4], i * 3);
  }
  return data;
}

it("preserves Bayer colors and low bits while scaling about black without altering recorded samples", () => {
  const wire = mosaic(21, 19, 16);
  const before = wire.slice();
  const { rgba, level } = renderBayerRG12p({ data: wire.buffer, width: 4, height: 4,
    digitalGainDb: 48, blackLevelPct: 16 * 100 / 4095 });
  expect(Array.from(new Uint8Array(rgba))).toEqual(Array(16).fill([79, 48, 1, 255]).flat());
  expect(level).toBeCloseTo(5 / 4079, 6);
  expect(wire).toEqual(before);
});

vi.mock("@modules/multi-fovea/raw-gain.worker.ts?worker&inline", () => ({ default: class {} }));

it("keeps one waiting frame per target and serves every target in turn", async () => {
  const { RawGainPreview } = await import("@modules/multi-fovea/raw-gain");
  const posted: number[] = [];
  const worker = {
    onmessage: undefined as undefined | ((event: { data: { rgba: ArrayBuffer; level: number } }) => void),
    postMessage: (input: { width: number }) => posted.push(input.width),
    terminate: vi.fn(),
  };
  const preview = new RawGainPreview(() => worker as unknown as Worker);
  const delivered: string[] = [];
  const submit = (key: string, width: number) => preview.submit(key, {
    data: new ArrayBuffer(1), width, height: 1, digitalGainDb: 0, blackLevelPct: 0,
  }, () => delivered.push(key + width));
  submit("A", 1);
  submit("B", 2);
  submit("C", 3);
  submit("B", 4);
  const reply = () => worker.onmessage!({ data: { rgba: new ArrayBuffer(4), level: 0 } });
  reply(); reply(); reply();
  expect(posted).toEqual([1, 4, 3]);
  expect(delivered).toEqual(["A1", "B4", "C3"]);
});
