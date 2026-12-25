// What the deleted CPU bricks drew. Made by test/fixtures/surface-stages.cpp.
import type { Picture, PictureFormat, Stages } from "@lib/surface/stages";
import fixture from "../fixtures/surface-stages.json";

export const bytesOf = (hex: string) => Uint8Array.from({ length: hex.length / 2 }, (_, i) => parseInt(hex.slice(2 * i, 2 * i + 2), 16));
const { width, height, turbo } = fixture;
const picture = (data: Picture["data"], format: PictureFormat): Picture => ({ data, width, height, format });
const left = picture(bytesOf(fixture.left), "rgba8"), right = picture(bytesOf(fixture.right), "rgba8");

export const TURBO_RGB = bytesOf(turbo);
export const DRAWN: { name: string; a: Picture; b: Picture | null; stages: Stages; wanted: Uint8Array }[] = [
  ...(["RB", "RC", "BR", "CR"] as const).map((style) =>
    ({ name: `anaglyph ${style}`, a: left, b: right, stages: { mix: { mode: "anaglyph" as const, style } }, wanted: bytesOf(fixture[style]) })),
  { name: "difference", a: left, b: right, stages: { mix: { mode: "difference" } }, wanted: bytesOf(fixture.difference) },
  { name: "disparity", a: picture(new Float32Array(bytesOf(fixture.depth).buffer), "f32"), b: null,
    stages: { range: { min: -256, max: 255 }, colormap: "turbo" }, wanted: bytesOf(fixture.disparity) },
];
