// Stand-in inputs for the dev server: any replay file missing from the served
// directory is drawn here, so the preview starts without a rendered replay.
import { existsSync } from "node:fs";
import { basename, join } from "node:path";

const WIDTH = 720, HEIGHT = 540;
const HZ = { wide: 47.25, tall: 52.75, ring: 47.25, "partial-ring": 47.25, checker: 47.25, blank: 47.25 };

const chip = (row, column) => (Math.imul(row * 31 + column + 1, 0x9e3779b1) >>> 13) & 1;
const cell = (value, count, size) => Math.floor(value / size * count);
const ring = (x, y, cx) => {
  const radius = Math.hypot(x - cx, y - HEIGHT / 2);
  return Math.abs(radius - 180) < 9 && chip(0, cell(Math.atan2(y - HEIGHT / 2, x - cx) + Math.PI, 48, 2 * Math.PI)) ? 210 : 20;
};
const dots = (x, y, rows, columns) => {
  const dy = (y / HEIGHT * rows) % 1 - .5;
  return Math.abs(dy) < .18 && chip(cell(y, rows, HEIGHT), cell(x, columns, WIDTH)) ? 200 : 20;
};
const DRAW = {
  wide: (x, y) => dots(x, y, 10, 32),
  tall: (x, y) => dots(y * WIDTH / HEIGHT, x * HEIGHT / WIDTH, 8, 35),
  checker: (x, y) => (cell(x, 16, WIDTH) + cell(y, 14, HEIGHT)) % 2 ? 180 : 20,
  ring: (x, y) => ring(x, y, WIDTH / 2),
  "partial-ring": (x, y) => ring(x, y, 60),
  blank: (x, y) => 24 + 24 * (cell(x, 12, WIDTH) + cell(y, 9, HEIGHT)) % 48,
};

export function raster(scene) {
  const draw = DRAW[scene] ?? DRAW.blank;
  const gray = new Uint8Array(WIDTH * HEIGHT);
  for (let y = 0, i = 0; y < HEIGHT; y++) for (let x = 0; x < WIDTH; x++) gray[i++] = draw(x, y);
  return gray;
}

/** An 8-bit grey bitmap: the one image format that needs no encoder. */
function bitmap(gray) {
  const header = Buffer.alloc(54 + 1024);
  header.write("BM");
  header.writeUInt32LE(header.length + gray.length, 2);
  header.writeUInt32LE(header.length, 10);
  header.writeUInt32LE(40, 14);
  header.writeInt32LE(WIDTH, 18);
  header.writeInt32LE(-HEIGHT, 22);
  header.writeUInt16LE(1, 26);
  header.writeUInt16LE(8, 28);
  for (let i = 0; i < 256; i++) header.fill(i, 54 + i * 4, 57 + i * 4);
  return Buffer.concat([header, gray]);
}

export function manifest() {
  const scenes = Object.keys(HZ);
  const source = scene => ({
    role: scene === "tall" || scene === "partial-ring" || scene === "checker" ? "R" : "L",
    seq: 1, seqExact: "1", deviceTimestampExact: "0", width: WIDTH, height: HEIGHT, originX: 0, originY: 0,
    scanMode: scene.endsWith("ring") ? "ring" : "sawtooth", contextId: scene, layoutId: scene,
  });
  return {
    generator: "synthetic", seed: 0,
    frames: Object.fromEntries(scenes.map(scene => [scene, { file: scene + ".gray", width: WIDTH, height: HEIGHT, hz: HZ[scene] }])),
    results: Object.fromEntries(scenes.map(scene => [scene, { readout: scene === "checker"
      ? { ok: false, reason: "too few spots", source: source(scene), cells: [] }
      : { ok: false, reason: "low contrast", circle: null, source: source(scene) } }])),
  };
}

function body(path) {
  if (path === "/readouts.json") return JSON.stringify(manifest());
  const scene = /^\/([\w-]+)\.gray$/.exec(path)?.[1];
  if (scene) return Buffer.from(raster(scene));
  const image = /^\/__internal-assets\/ui-redesign\/scene-([\w-]+)\.webp$/.exec(path)?.[1];
  if (image) return bitmap(raster({ left: "wide", right: "tall", wide: "blank" }[image] ?? "checker"));
}

export const syntheticInputs = {
  name: "virtual-synthetic-inputs",
  configureServer(server) {
    server.middlewares.use((request, response, next) => {
      const { pathname } = new URL(request.url ?? "/", "http://localhost");
      const synthetic = existsSync(join(server.config.root, basename(pathname))) ? undefined : body(pathname);
      if (synthetic === undefined) return next();
      response.end(synthetic);
    });
  },
};
