// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import lab from "./lab.png";
import table from "./table.webp";
import chart from "./chart.webp";
import ring from "./ring.webp";
import strip from "./strip.webp";
import chartL from "./chart-left.webp";
import chartR from "./chart-right.webp";
import ringL from "./ring-left.webp";
import ringR from "./ring-right.webp";
import stripL from "./strip-left.webp";
import stripR from "./strip-right.webp";
import type { VisitScan } from "../planner/scan";
import { ledTrace, scanDisplacement, parallax, position, stations, stationNames, zoom, type Eye } from "./bench";

type View = {
  seconds: number;
  eye?: Eye;
  x?: number;
  y?: number;
  distance?: number | null;
  scan?: VisitScan;
  gainDb?: number;
  exposureUs?: number;
};

function surface(width: number, height: number) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

function emitter(r: number, hue: string) {
  const tile = surface(160, 160);
  const ctx = tile.getContext("2d")!;
  const g = ctx.createRadialGradient(80, 80, 0, 80, 80, 80);
  for (const [at, color] of [[0, "#ffffff"], [r, "#fcfeff"], [1.7*r, hue+"d8"],
    [2.6*r, hue+"60"], [4*r, hue+"20"], [1, hue+"00"]] as const) g.addColorStop(at, color);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 160, 160);
  return tile;
}

export async function loadBench() {
  const assets = { lab, table, chartC: chart, ringC: ring, stripC: strip, chartL, chartR, ringL, ringR, stripL, stripR };
  const textures = {} as Record<keyof typeof assets, HTMLImageElement>;
  await Promise.all((Object.keys(assets) as (keyof typeof assets)[]).map(async key => {
    const img = new Image();
    img.src = assets[key];
    await img.decode();
    textures[key] = img;
  }));
  const room = surface(1440,1080);
  const bg = room.getContext("2d")!;
  bg.filter = "blur(2.2px) brightness(83%)";
  bg.drawImage(textures.lab, -8, -6, 1456, 1092);

  const cyan = emitter(.106, "#428fff"), gold = emitter(.115, "#ff8522");
  const integrated = new Map<string, HTMLCanvasElement>();
  function sweptMount(eye: Eye, scan: VisitScan) {
    const key = [eye, scan.scan_amp, scan.scan_axis_deg, scan.scan_ratio].join("/");
    const cached = integrated.get(key);
    if (cached) return cached;
    const mount = surface(400, 600);
    const exposure = mount.getContext("2d")!;
    exposure.globalCompositeOperation = "lighter";
    exposure.globalAlpha = 1 / 48;
    for (let i = 0; i < 48; i++) {
      const p = scanDisplacement(scan, i / 48);
      exposure.drawImage(textures[`ring${eye}`], 95 + p.x, 90 + p.y, 210, 416);
    }
    if (integrated.size >= 4) integrated.clear();
    integrated.set(key, mount);
    return mount;
  }
  const noise = surface(173, 131);
  const grain = noise.getContext("2d")!;
  const tile = grain.createImageData(noise.width, noise.height);
  let state = 725;
  for (let i = 0; i < tile.data.length; i += 4) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    tile.data[i] = tile.data[i+1] = tile.data[i+2] = state >>> 24;
    tile.data[i+3] = 255;
  }
  grain.putImageData(tile, 0, 0);

  return function draw(ctx: CanvasRenderingContext2D, { seconds, eye = "C", x = 720, y = 540,
    distance = null, scan, exposureUs = 8000, gainDb = 3.5 }: View) {
    const { width, height } = ctx.canvas;
    const scale = zoom[eye];
    const shift = (depth: number) => parallax(eye, depth, distance);
    ctx.save();
    ctx.scale(width / 1440, height / 1080);
    ctx.save();
    ctx.translate(720, 540);
    ctx.scale(scale, scale);
    ctx.translate(-x, -y);
    ctx.fillStyle = "#252c35";
    ctx.fillRect(0, 0, 1440, 1080);
    ctx.drawImage(room, shift(11000), 0);
    ctx.drawImage(textures.table, shift(5000)-30, 626, 1500, 500);
    for (const name of stationNames) {
      const stage = stations[name];
      const center = position(name, seconds);
      const u = center.x + shift(stage.distance);
      if (Math.abs(u - x) > 720 / scale + 145) continue;
      ctx.save();
      ctx.translate(u, stage.rail);
      const shadow = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
      shadow.addColorStop(0, "#04050bca");
      shadow.addColorStop(1, "#0b0e1300");
      ctx.save();
      ctx.translate(8, -16);
      ctx.scale(88, 17);
      ctx.fillStyle = shadow;
      ctx.fillRect(-1, -1, 2, 2);
      ctx.restore();
      if (name === "ring" && eye !== "C" && scan?.scan_mode === "ellipse" && scan.scan_amp > 0)
        ctx.drawImage(sweptMount(eye, scan), -200, -520);
      else ctx.drawImage(textures[`${name}${eye}`], -105, -430, 210, 416);
      ctx.translate(0, center.y - stage.rail);
      ctx.globalCompositeOperation = "lighter";
      const phase = Math.floor(seconds * 7);
      if (name === "ring") {
        const size = eye === "C" ? 30 : scan ? 7 : 12;
        for (const p of ledTrace(eye, scan))
          ctx.drawImage(gold, p.x - size / 2, p.y - size / 2, size, size);
      }
      if (name === "strip") {
        for (let i = 0; i < 80; i++) {
          ctx.globalAlpha = ((i + phase) * 17 % 41 < 15) ? .42 : .88;
          ctx.drawImage(cyan, (i-39.5)*1.65-7, -7, 14, 14);
        }
      }
      ctx.restore();
    }
    ctx.restore();
    const light = Math.pow(exposureUs / 8000 * 10 ** ((gainDb-3.5)/20), .5);
    if (light < 1) {
      ctx.fillStyle = `rgba(0,0,0,${1-light})`;
      ctx.fillRect(0,0,1440,1080);
    } else if (light > 1) {
      ctx.globalCompositeOperation = "lighter";
      for (let i = 1; i < light; i *= 2) {
        ctx.globalAlpha = Math.min(1,light/i-1);
        ctx.drawImage(ctx.canvas,0,0,1440,1080);
      }
      ctx.globalAlpha=1;
      ctx.globalCompositeOperation = "source-over";
    }
    const falloff = ctx.createRadialGradient(720,540,290,720,540,920);
    falloff.addColorStop(0,"#060a1200");
    falloff.addColorStop(1,"#060a1245");
    ctx.fillStyle = falloff;
    ctx.fillRect(0,0,1440,1080);
    ctx.translate(-(Math.floor(seconds*227) + eye.charCodeAt(0)) % 173, -Math.floor(seconds*197) % 131);
    ctx.globalAlpha = .018 + Math.max(0, gainDb-3.5)*.002;
    ctx.fillStyle = ctx.createPattern(noise, "repeat")!;
    ctx.fillRect(0,0,1620,1220);
    ctx.restore();
  };
}
