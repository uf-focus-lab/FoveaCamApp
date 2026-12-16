// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
export type DetectionFrame = { width: number; height: number; channels: number; data: ArrayBuffer };
type Emitter = { kind: "ring" | "strip"; x: number; y: number; angleDeg: number };
export type AutoDetection = Emitter & { id: number; missed?: number };
type Track = AutoDetection & { vx: number; vy: number; hits: number; missed: number };

// A two-cell search connects lit chips across the dark gaps in a code.
const pitch = 4;
const border = 2;
const links = Array.from({ length: 25 }, (_, i) => [i % 5 - 2, Math.floor(i / 5) - 2]);

class Components {
  private readonly light: Uint8Array;
  private readonly stride: number;
  private readonly cells: Uint8Array;
  private readonly queue: Int32Array;
  private readonly neighbors: number[];

  constructor(readonly width: number, readonly height: number) {
    this.light = new Uint8Array(width * height);
    this.stride = Math.ceil(width / pitch) + 2 * border;
    this.cells = new Uint8Array(this.stride * (Math.ceil(height / pitch) + 2 * border));
    this.queue = new Int32Array(this.cells.length);
    this.neighbors = links.map(([dx, dy]) => dy * this.stride + dx);
  }

  find({ channels, data }: DetectionFrame) {
    const { width, height, light, cells, stride } = this;
    const pixels = new Uint8Array(data);
    let peak = 0;
    for (let i = 0, j = 0; i < light.length; i++, j += channels) {
      const level = channels === 1 ? pixels[j] : Math.max(pixels[j], pixels[j + 1], pixels[j + 2]);
      light[i] = level;
      if (level > peak) peak = level;
    }
    if (peak < 112) return [];
    // The 95th percentile follows background exposure without letting a
    // saturated strip set the threshold for a dimmer point emitter.
    const histogram = new Uint32Array(256);
    for (let i = 0; i < light.length; i += 31) histogram[light[i]]++;
    let background = 255, count = 0;
    while ((count += histogram[background]) < light.length * .05 / 31) background--;
    const cutoff = Math.max(105, Math.min(.9 * peak, background + (peak - background) / 3));
    for (let y = 0, i = 0; y < height; y++) {
      const row = (border + Math.floor(y / pitch)) * stride + border;
      for (let x = 0; x < width; x++, i++) {
        if (light[i] >= cutoff) cells[row + Math.floor(x / pitch)] = 1;
      }
    }
    const emitters = [];
    for (let i = 0; i < cells.length; i++) {
      if (!cells[i]) continue;
      const size = this.collect(i);
      const emitter = this.measure(size, cutoff);
      if (emitter) emitters.push(emitter);
    }
    return emitters.sort((a, b) => b.score - a.score).slice(0, 16);
  }

  private collect(first: number) {
    const { cells, queue, neighbors } = this;
    queue[0] = first;
    cells[first] = 0;
    let end = 1;
    for (let j = 0; j < end; j++) {
      for (const offset of neighbors) {
        const next = queue[j] + offset;
        if (!cells[next]) continue;
        cells[next] = 0;
        queue[end++] = next;
      }
    }
    return end;
  }

  private measure(size: number, cutoff: number): (Emitter & { score: number }) | undefined {
    const { width, height, queue, stride, light } = this;
    let n = 0, sx = 0, sy = 0, xx = 0, xy = 0, yy = 0, sum = 0;
    let x0 = width, y0 = height, x1 = 0, y1 = 0;
    for (let i = 0; i < size; i++) {
      const u = (queue[i] % stride - border) * pitch;
      const v = (Math.floor(queue[i] / stride) - border) * pitch;
      for (let y = v; y < Math.min(height, v + pitch); y++) {
        for (let x = u; x < Math.min(width, u + pitch); x++) {
          const level = light[y * width + x];
          if (level < cutoff) continue;
          n++; sum += level;
          sx += x; sy += y; xx += x * x; xy += x * y; yy += y * y;
          x0 = Math.min(x0, x); x1 = Math.max(x1, x);
          y0 = Math.min(y0, y); y1 = Math.max(y1, y);
        }
      }
    }
    if (n < 4) return;
    const w = x1 - x0 + 1, h = y1 - y0 + 1;
    const x = (x0 + x1) / 2, y = (y0 + y1) / 2;
    sx /= n; sy /= n;
    xx = xx / n - sx * sx;
    xy = xy / n - sx * sy;
    yy = yy / n - sy * sy;
    const gap = Math.hypot(xx - yy, 2 * xy);
    const major = (xx + yy + gap) / 2, minor = (xx + yy - gap) / 2;
    const length = Math.sqrt(12 * major);
    const thickness = Math.sqrt(12 * Math.max(0, minor));
    const strip = length > 15 && length > 4 * thickness && thickness < 40 && n >= length * .35;
    // Short dim streaks are common in reflections. Reject them even if a
    // few pixels are bright enough to connect the component.
    const brightness = sum / n;
    if (strip && length < 48 && brightness < Math.max(185, 1.3 * cutoff)) return;
    if (!strip) {
      const diameter = Math.max(w, h);
      if (major > 4 * minor || diameter > 16 || n < w * h * .35) return;
      if (diameter > 6 && n > w * h * .94) return;
      if (light[Math.round(y) * width + Math.round(x)] < cutoff) return;
    }
    const angle = Math.atan2(2 * xy, xx - yy) / 2;
    // Sample beyond the strip's bloom, which can span multiple rows even
    // when the underlying LED code is narrow.
    const radius = strip ? Math.max(10, .87 * thickness + 8) : Math.max(w, h) * .65 + 4;
    let outer = 0, samples = 0;
    for (let i = 0; i < 16; i++) {
      const a = angle + Math.PI * i / 8;
      const dx = strip ? length * (i % 8 - 3.5) / 8 : 0;
      const dy = i < 8 ? radius : -radius;
      const u = Math.round(x + (strip ? dx * Math.cos(angle) - dy * Math.sin(angle) : radius * Math.cos(a)));
      const v = Math.round(y + (strip ? dx * Math.sin(angle) + dy * Math.cos(angle) : radius * Math.sin(a)));
      if (u < 0 || u >= width || v < 0 || v >= height) continue;
      outer += light[v * width + u];
      samples++;
    }
    const contrast = brightness - outer / samples;
    const sparseStrip = strip && n < length * Math.max(1.8, .45 * thickness);
    if (samples < 6 || contrast < brightness * (sparseStrip ? .85 : strip ? .55 : .65)) return;
    return { kind: strip ? "strip" : "ring", x, y, angleDeg: strip ? angle * 180 / Math.PI : 0,
      score: contrast * Math.sqrt(n) };
  }
}

export class LedDetector {
  private components?: Components;
  private tracks: Track[] = [];
  private nextId = 1;

  update(frame: DetectionFrame): AutoDetection[] {
    if (this.components?.width !== frame.width || this.components.height !== frame.height) {
      this.components = new Components(frame.width, frame.height);
      this.tracks = [];
    }
    const observations = this.components.find(frame);
    const pairs = this.tracks.flatMap(t => observations.flatMap(o => {
      const dt = t.missed + 1;
      const distance = Math.hypot(t.x + t.vx * dt - o.x, t.y + t.vy * dt - o.y);
      return o.kind === t.kind && distance <= 42 + 8 * t.missed ? [{ t, o, distance }] : [];
    })).sort((a, b) => a.distance - b.distance);
    const seen = new Set<Track>(), used = new Set<Emitter>();
    for (const { t, o } of pairs) {
      if (seen.has(t) || used.has(o)) continue;
      seen.add(t); used.add(o);
      const dt = t.missed + 1;
      t.vx = .5 * (t.vx + (o.x - t.x) / dt);
      t.vy = .5 * (t.vy + (o.y - t.y) / dt);
      if (Math.hypot(o.x - t.x, o.y - t.y) > 1) {
        t.x = o.x;
        t.y = o.y;
      }
      const turn = o.angleDeg - t.angleDeg;
      const delta = turn - 180 * Math.round(turn / 180);
      if (Math.abs(delta) > 1) t.angleDeg += delta * .5;
      t.hits++;
      t.missed = 0;
    }
    this.tracks = this.tracks.filter(t => seen.has(t) || (t.hits >= 2 && ++t.missed < 5));
    for (const o of observations) {
      if (!used.has(o)) this.tracks.push({ ...o, id: this.nextId++, vx: 0, vy: 0, hits: 1, missed: 0 });
    }
    return this.tracks.filter(t => t.hits >= 2).map(({ id, kind, x, y, angleDeg, missed }) =>
      ({ id, kind, x, y, angleDeg, missed }));
  }
}
