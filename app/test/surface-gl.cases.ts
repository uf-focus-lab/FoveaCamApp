// Runs in a page: the shader against the CPU form of every stage, and a lost context.
import { createGlRenderer } from "@lib/surface/renderer";
import { CHANNELS, type Picture, type Develop, type PictureFormat, type Stages } from "@lib/surface/stages";
import { renderStages } from "./helpers/surface-reference";
import { renderBayerRG12p } from "@modules/multi-fovea/raster";
import { DRAWN } from "./helpers/surface-fixture";

/** Texels shown as they are must match exactly; where the GPU blends or raises to a power it rounds its own way. */
const EXACT = 0, ROUNDED = 1;

let seed = 7;
const random = () => ((seed = (seed * 48271) % 2147483647) / 2147483647);
function noise(format: PictureFormat, width = 61, height = 37): Picture {
  const n = width * height * CHANNELS[format];
  const data = format === "bayer12p" ? Uint8Array.from({ length: n }, () => random() * 256) : format === "f32" ? Float32Array.from({ length: n }, () => random() * 600 - 300)
    : Uint8Array.from({ length: n }, (_, i) => (format === "rgba8" && i % 4 === 3 ? 255 : random() * 256));
  return { data, width, height, format };
}
const rgba = noise("rgba8"), rgb = noise("rgb8", 50, 41), gray = noise("gray8"), depth = noise("f32");
const own = [61, 37] as const;
type Case = [name: string, a: Picture, b: Picture | null, stages: Stages, size: readonly [number, number], tolerance: number, wanted?: Uint8Array];
const mosaic: Picture = noise("bayer12p", 64, 38);
const developed = (develop: Develop): Case => [`mosaic at ${develop.gainDb} dB`, { ...mosaic, develop }, null, {}, [64, 38], ROUNDED,
  new Uint8Array(renderBayerRG12p({ ...mosaic, data: mosaic.data.buffer as ArrayBuffer, develop }).data)];
const cases: Case[] = [
  ["rgba", rgba, null, {}, own, EXACT],
  ["rgb", rgb, null, {}, [50, 41], EXACT],
  ["gray", gray, null, {}, own, EXACT],
  ["nearest zoom", rgba, null, { filter: "nearest" }, [244, 148], EXACT],
  ["nearest crop", rgba, null, { filter: "nearest", crop: { x: 5, y: 9, width: 20, height: 10 } }, [100, 50], EXACT],
  ["channel", rgba, null, { channel: 1 }, own, EXACT],
  ["invert", rgba, null, { invert: true }, own, EXACT],
  ["disparity colors", depth, null, { range: { min: -256, max: 255 }, colormap: "turbo" }, own, EXACT],
  ["match colors", gray, null, { colormap: "blue-red" }, own, EXACT],
  ["anaglyph RC", rgba, gray, { mix: { mode: "anaglyph", style: "RC" } }, own, EXACT],
  ["anaglyph BR", rgba, noise("rgba8"), { mix: { mode: "anaglyph", style: "BR" } }, own, EXACT],
  ["difference", rgba, noise("rgba8"), { mix: { mode: "difference" } }, own, EXACT],
  ["beside", rgba, rgb, { mix: { mode: "beside" } }, [111, 37], EXACT],
  ["range", gray, null, { range: { min: 40, max: 90 } }, own, ROUNDED],
  ["gain", rgba, null, { gainDb: 6, black: 0.05 }, own, ROUNDED],
  ["gamma", rgba, null, { gamma: 2.2 }, own, ROUNDED],
  ["linear zoom", rgba, null, {}, [200, 121], ROUNDED],
  ["linear shrink", rgba, null, {}, [17, 11], ROUNDED],
  ["linear crop past the edge", rgba, null, { crop: { x: 50, y: 30, width: 20, height: 10 } }, [64, 32], ROUNDED],
  developed({ gainDb: 0, black: 0 }),
  developed({ gainDb: 12, black: 0.05 }),
  ...DRAWN.map(({ name, a, b, stages, wanted }): Case => [`${name}, as the CPU drew it`, a, b, stages, [a.width, a.height], EXACT, wanted]),
];

function pixels(bitmap: ImageBitmap): Uint8ClampedArray {
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height), context = canvas.getContext("2d")!;
  context.drawImage(bitmap, 0, 0);
  return context.getImageData(0, 0, canvas.width, canvas.height).data;
}

export async function run() {
  let gl: WebGL2RenderingContext | undefined;
  const getContext = OffscreenCanvas.prototype.getContext as (...args: unknown[]) => unknown;
  OffscreenCanvas.prototype.getContext = function (...args: unknown[]) {
    const context = getContext.apply(this, args);
    if (args[0] === "webgl2") gl = context as WebGL2RenderingContext;
    return context;
  } as never;
  const seen: string[] = [];
  let restored!: () => void;
  const back = new Promise<void>((resolve) => (restored = resolve));
  const renderer = createGlRenderer({ lost: () => seen.push("lost"), restored: () => (seen.push("restored"), restored()) });
  if (!renderer || !gl) return { failed: ["no WebGL2"], rows: [] };

  const rows: { name: string; worst: number; off: number; tolerance: number }[] = [];
  const check = (list: Case[], prefix = "") => {
    for (const [name, a, b, stages, [width, height], tolerance, drawnBefore] of list) {
      const slots = [{}, {}];
      renderer.upload(slots[0]!, a);
      if (b) renderer.upload(slots[1]!, b);
      const drawn = pixels(renderer.draw(slots[0]!, b && slots[1]!, stages, width, height)!);
      const wanted = drawnBefore ?? renderStages(a, b, stages, width, height);
      let worst = 0, off = 0;
      for (let i = 0; i < wanted.length; i++) {
        const d = Math.abs(wanted[i]! - drawn[i]!);
        worst = Math.max(worst, d);
        off += d ? 1 : 0;
      }
      rows.push({ name: prefix + name, worst, off: off / wanted.length, tolerance });
      for (const slot of slots) renderer.release(slot);
    }
  };
  check(cases);

  const lose = gl.getExtension("WEBGL_lose_context")!;
  const slot = {};
  renderer.upload(slot, rgba);
  lose.loseContext();
  await new Promise((resolve) => setTimeout(resolve, 100));
  const while_lost = renderer.draw(slot, null, {}, 8, 8);
  lose.restoreContext();
  await Promise.race([back, new Promise((resolve) => setTimeout(resolve, 3000))]);
  if (seen.join() === "lost,restored") check(cases.slice(0, 9), "after a lost context: ");
  const failed = rows.filter(({ worst, tolerance }) => worst > tolerance).map(({ name, worst }) => `${name}: off by ${worst}`);
  if (seen.join() !== "lost,restored" || while_lost) failed.push(`context loss: ${seen.join() || "not noticed"}`);
  if (gl.getError()) failed.push("a GL error is pending");
  return { failed, rows };
}
