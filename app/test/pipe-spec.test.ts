// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The packed, unpacked and compressed geometry a raw pipe declares.

import { describe, expect, it } from "vitest";
import { compressPipeSpec, raw12pPipeSpec, rawPipeSpec, zlibBound } from "@orchestrator/pipe-spec";

const camera = (serial: string, format = "BayerRG12p", w = 640, h = 480) => ({
  serial,
  pixel_format: format,
  getFeatureInt: (name: string) => (name === "Width" ? w : name === "Height" ? h : 0),
});

describe("raw12pPipeSpec (packed geometry)", () => {
  it("packs 12p as 2 samples per 3 bytes with U8 opaque byte stream", () => {
    const cam = camera("G", "BayerRG12p", 640, 480);
    const spec = raw12pPipeSpec(cam);
    expect(spec.dtype).toBe("U8");
    expect(spec.channels).toBe(1);
    expect(spec.significantBits).toBe(12);
    expect(spec.stride).toBe((640 * 12) / 8); // 960
    expect(spec.bytesPerFrame).toBe(960 * 480);
    expect(spec.maxBytes).toBe(960 * 480);
    expect(spec.pixelFormat).toBe("BayerRG12p");
    expect(spec.width).toBe(640);
    expect(spec.height).toBe(480);
  });

  it("packs a whole-byte format (Mono8) to its own byte count", () => {
    const cam = camera("H", "Mono8", 512, 512);
    const spec = raw12pPipeSpec(cam);
    expect(spec.stride).toBe(512);
    expect(spec.bytesPerFrame).toBe(512 * 512);
    expect(spec.significantBits).toBe(8);
  });
});

describe("compressPipeSpec (/zlib sibling advert)", () => {
  it("keeps the SOURCE active dims, suffixes the format, grows only the slot", async () => {
    const src = raw12pPipeSpec(camera("Z", "BayerRG12p", 640, 480));
    const out = compressPipeSpec(src);
    expect(out.id).toBe("camera/Z/raw12p/zlib");
    expect(out.pixelFormat).toBe("BayerRG12p/zlib");
    expect(out.significantBits).toBe(12);
    // The brick forwards the source frame's identity per blob (core test 32):
    // the output ring must admit the source's max ACTIVE dims — only maxBytes
    // grows to the zlib worst case (regression: maxHeight=1 rejected every
    // offer() and the stream recorded zero frames).
    expect(out.maxWidth).toBe(src.maxWidth ?? src.stride);
    expect(out.maxHeight).toBe(src.maxHeight ?? src.height);
    expect(out.maxBytes).toBe(zlibBound(Math.max(src.maxBytes ?? 0, src.bytesPerFrame)));
    expect(out.maxBytes!).toBeGreaterThan(src.bytesPerFrame);
  });
});

describe("rawPipeSpec (unpacked container geometry)", () => {
  it("unpacks a 12p format to a U16 container", () => {
    const cam = camera("I", "BayerRG12p", 640, 480);
    const spec = rawPipeSpec(cam);
    expect(spec.dtype).toBe("U16");
    expect(spec.stride).toBe(640 * 2);
    expect(spec.bytesPerFrame).toBe(640 * 2 * 480);
    expect(spec.significantBits).toBe(12);
  });

  it("keeps a whole-byte format as a U8 container", () => {
    const cam = camera("J", "BayerRG8", 512, 512);
    const spec = rawPipeSpec(cam);
    expect(spec.dtype).toBe("U8");
    expect(spec.stride).toBe(512);
    expect(spec.significantBits).toBe(8);
  });
});
