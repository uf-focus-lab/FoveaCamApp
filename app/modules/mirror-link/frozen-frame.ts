// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// A frozen decoder frame on disk: its picture, then what it says of the scan. What cannot
// be drawn or described leaves neither.
// spec: docs/spec/application/mirror-link.md#parts

import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { dirname, extname, isAbsolute, join } from "node:path";
import { captureJsonReplacer } from "@lib/capture-preview";
import type { DecoderCellId, DecoderInspection } from "@lib/decoder-inspection";
import type { Eye } from "@lib/eyes";
import type { CaptureAccessories } from "@orchestrator/accessories";
import { writeFramePng } from "@orchestrator/frame-png";

export type FrozenFrame = { frame: DecoderInspection; accessories: Promise<CaptureAccessories | null> };

/** Writes `<path>.png` and its JSON; answers the picture's path. `selectedCell`: other
 *  than the one frozen with it, null for none. */
export async function saveFrozenFrame(side: Eye, frozen: FrozenFrame, path: string, selectedCell?: DecoderCellId | null): Promise<string> {
  if (!isAbsolute(path)) throw new Error("Choose an absolute image path");
  const output = extname(path).toLowerCase() === ".png" ? path : `${path}.png`;
  const sidecar = `${output.slice(0, -4)}.json`;
  const directory = await mkdtemp(join(dirname(output), ".decoder-inspection-"));
  try {
    const { pixels, source, channels, ...info } = frozen.frame;
    const requested = selectedCell === undefined ? info.selectedCell : selectedCell;
    const selection = requested && info.cells.some(cell =>
      cell.row === requested.row && cell.column === requested.column) ? requested : null;
    const png = join(directory, "frame.png");
    const json = join(directory, "frame.json");
    const encoding = await writeFramePng(png, pixels, source.width, source.height, channels, info.kind === "checker" ? 16 : 8);
    const accessories = await frozen.accessories;
    await writeFile(json, JSON.stringify({
      schema: "foveacam.decoder-inspection.v1",
      side, source, channels, ...info,
      selectedCell: selection,
      ...(info.kind === "checker" ? encoding : { png_bit_depth: 8 }),
      inversion_applied_to_samples: false,
      ...(accessories ? { accessories: accessories.document } : {}),
    }, captureJsonReplacer, 2));
    await rename(png, output);
    await rename(json, sidecar);
    return output;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
