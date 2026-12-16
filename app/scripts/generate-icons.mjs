// Copyright (c) 2026 Yuxuan Zhang. MIT licensed.
// Rebuild every shipped icon from the authored SVG. No platform tools needed.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { Resvg } from "@resvg/resvg-js";

const assets = fileURLToPath(new URL("../assets/", import.meta.url));
const source = await readFile(path.join(assets, "icon.svg"), "utf8");
const sizes = [16, 24, 32, 48, 64, 128, 256, 512, 1024];
const images = new Map();
await mkdir(path.join(assets, "icons"), { recursive: true });

for (const size of sizes) {
  const png = new Resvg(source, {
    fitTo: { mode: "width", value: size },
    font: { loadSystemFonts: false },
  }).render().asPng();
  images.set(size, png);
  await writeFile(path.join(assets, "icons", `${size}x${size}.png`), png);
}
await writeFile(path.join(assets, "icon.png"), images.get(1024));

// ICO directory + actual PNG images (supported by Windows Vista and later).
// Keep native small images, so Explorer never has to shrink a single 256px icon.
const windowsSizes = [16, 24, 32, 48, 64, 128, 256];
const directory = Buffer.alloc(6 + windowsSizes.length * 16);
directory.writeUInt16LE(1, 2);
directory.writeUInt16LE(windowsSizes.length, 4);
let offset = directory.length;
for (const [index, size] of windowsSizes.entries()) {
  const png = images.get(size);
  const entry = 6 + index * 16;
  directory[entry] = size === 256 ? 0 : size;
  directory[entry + 1] = size === 256 ? 0 : size;
  directory.writeUInt16LE(1, entry + 4);
  directory.writeUInt16LE(32, entry + 6);
  directory.writeUInt32LE(png.length, entry + 8);
  directory.writeUInt32LE(offset, entry + 12);
  offset += png.length;
}
await writeFile(
  path.join(assets, "icon.ico"),
  Buffer.concat([directory, ...windowsSizes.map((size) => images.get(size))]),
);

// Native ICNS PNG representations, including macOS Retina slots. Each chunk
// length includes its eight-byte type/length header; the file has its own header.
const macSlots = [
  ["icp4", 16], ["icp5", 32], ["icp6", 64],
  ["ic07", 128], ["ic08", 256], ["ic09", 512], ["ic10", 1024],
  ["ic11", 32], ["ic12", 64], ["ic13", 256], ["ic14", 512],
];
const chunks = macSlots.map(([type, size]) => {
  const png = images.get(size);
  const header = Buffer.alloc(8);
  header.write(type, 0, 4, "ascii");
  header.writeUInt32BE(png.length + 8, 4);
  return Buffer.concat([header, png]);
});
const header = Buffer.alloc(8);
header.write("icns", 0, 4, "ascii");
header.writeUInt32BE(8 + chunks.reduce((sum, chunk) => sum + chunk.length, 0), 4);
await writeFile(path.join(assets, "icon.icns"), Buffer.concat([header, ...chunks]));
console.log(`Generated ${sizes.length} PNG sizes, icon.png, icon.ico, and icon.icns from icon.svg.`);
