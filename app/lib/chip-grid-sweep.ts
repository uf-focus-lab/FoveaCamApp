/** A resolved, upright array with long illuminated margins. Infer carrier
 * spacing from repeated optical structure, independently of the row clock. */
type Raster = { pixels: Uint8Array; w: number; h: number };
const median = (values: number[]) => values.sort((a, b) => a - b)[values.length >> 1];

function carriers({ pixels, w, h }: Raster) {
  // Vertical averages in short bands preserve carrier phase through bow
  // and small rotations. Suppress the slowly varying ambient field.
  const bands = 12, width = 18;
  const mean = new Float64Array(w);
  const profiles = Array.from({ length: bands }, (_, j) => {
    const line = new Float64Array(w);
    for (let y = Math.floor((j + 2) * h / (bands + 4)); y < (j + 3) * h / (bands + 4); y += 4) {
      for (let x = 0; x < w; x++) line[x] += pixels[y * w + x];
    }
    for (let x = 0; x < w; x++) mean[x] += line[x];
    const result = new Float64Array(w);
    let sum = 0;
    for (let x = 0; x < 10; x++) sum += line[x];
    for (let x = 5; x < w - 5; x++) {
      sum += line[x+5];
      result[x] = line[x] - sum / 11;
      sum -= line[x-5];
    }
    return result;
  });
  // A pair of opposed side steps brackets the emitting region.
  let left = 0, right = 0, rise = 0, fall = 0;
  for (let x = width + 10; x < w - width - 10; x++) {
    let diff = 0;
    for (let i = 0; i < width; i++) diff += mean[x + i] - mean[x - 1 - i];
    if (x < w / 2 && diff > rise) { left = x; rise = diff; }
    if (x > w / 2 && -diff > fall) { right = x; fall = -diff; }
  }
  const span = right - left;
  if (span < 150 || Math.min(rise, fall) < h * width) return;
  const lo = left + Math.round(.04 * span), hi = right - Math.round(.04 * span);
  const correlation = new Float64Array(45);
  for (const line of profiles) {
    for (let d = 0; d < correlation.length; d++) {
      let sum = 0;
      for (let x = lo; x < hi - d; x++) sum += line[x] * line[x + d];
      correlation[d] += sum / (hi - lo - d);
    }
  }
  let lag = 0, best = .12 * correlation[0];
  for (let d = 4; d <= 21; d++) {
    const score = correlation[d] + .5 * correlation[2 * d];
    if (score > best * 1.2 && correlation[d] > correlation[d - 1] && correlation[d] >= correlation[d + 1]) {
      best = score;
      lag = d;
    }
  }
  if (!lag || span / lag < 24) return;
  // Search only the fundamental's neighborhood. Sum power across bands
  // rather than summing complex amplitudes with different phases.
  let pitch = 0, offsets: number[] = [], power = 0;
  for (const harmonic of [1, 2, 3]) {
    if (lag / harmonic < 3.5) break;
    for (let step = -14; step <= 14; step++) {
      const candidate = (lag + step * .05) / harmonic, omega = 2 * Math.PI / candidate;
      const co = Math.cos(omega), si = Math.sin(omega);
      let strength = 0;
      // Four independent recurrences can run in parallel. Preserve the
      // original summation order within each of the twelve bands.
      const phases: number[] = [];
      for (let j = 0; j < bands; j += 4) {
        const a = profiles[j], b = profiles[j+1], c = profiles[j+2], d = profiles[j+3];
        let ar=0, ai=0, br=0, bi=0, cr=0, ci=0, dr=0, di=0;
        for (let x = hi - 1; x >= lo; x--) {
          const ra = ar*co - ai*si + a[x]; ai = ar*si + ai*co; ar = ra;
          const rb = br*co - bi*si + b[x]; bi = br*si + bi*co; br = rb;
          const rc = cr*co - ci*si + c[x]; ci = cr*si + ci*co; cr = rc;
          const rd = dr*co - di*si + d[x]; di = dr*si + di*co; dr = rd;
        }
        strength += Math.hypot(ar,ai);
        strength += Math.hypot(br,bi);
        strength += Math.hypot(cr,ci);
        strength += Math.hypot(dr,di);
        phases.push(Math.atan2(ai,ar)/omega, Math.atan2(bi,br)/omega,
          Math.atan2(ci,cr)/omega, Math.atan2(di,dr)/omega);
      }
      if (strength > power) { power = strength; offsets = phases; pitch = candidate; }
    }
  }
  if (!pitch || power < .12 * (hi - lo) * Math.sqrt(correlation[0] * bands)) return;
  for (let j = 1; j < bands; j++) offsets[j] += pitch * Math.round((offsets[j-1] - offsets[j]) / pitch);
  const slope = median(offsets.slice(4).map((v, j) => (v - offsets[j]) / 4));
  const center = lo + median(offsets.map((v, j) => v - slope * (j - (bands - 1) / 2)));
  const drift = slope * (bands + 4) / h;
  const origin = center + Math.round(((left + right) / 2 - center) / pitch) * pitch;
  return { origin, drift, pitch, span };
}

/** Follow the clock in both directions from an interior band. An isolated
 * missing transition coasts at local pitch. Strong transitions can pull
 * the pitch smoothly as the scanner slows down near a turnaround. */
export function trackSweepClock(signal: Float64Array, tryAlternates = false) {
  const n = signal.length;
  const peaks: number[] = [];
  for (let i = 6; i < n - 6; i++) {
    if (signal[i] > signal[i - 1] && signal[i] >= signal[i + 1]) peaks.push(i);
  }
  const inner = peaks.filter(v => v > n * .26 && v < n * .74);
  const selected: number[] = [];
  for (const p of inner.sort((a,b) => signal[b] - signal[a])) {
    if (selected.every(q => Math.abs(q - p) >= 8)) selected.push(p);
    if (selected.length >= n / 42) break;
  }
  if (selected.length < 8) return;
  selected.sort((a,b) => a-b);
  let best = 0, seed = 0, period = 0;
  const candidates: { at: number; step: number; score: number }[] = [];
  for (const p of selected) {
    let localBest = 0, localStep = 0;
    for (let d = 10; d <= Math.min(48, n / 16); d += .5) {
      let score = 0;
      for (let k = -6; k <= 6; k++) {
        const i = Math.round(p + k * d);
        if (i < d*.4 || i + Math.round(d*.4) >= n) continue;
        const contrast = signal[i] - .5 * (signal[i - Math.round(d*.4)] + signal[i + Math.round(d*.4)]);
        if (contrast > 0) score += Math.min(1, contrast / (signal[i] + .001) * 2);
      }
      if (score > best) { best = score; seed = p; period = d; }
      if (score > localBest) { localBest = score; localStep = d; }
    }
    if (tryAlternates && localBest >= 4.5) candidates.push({ at: p, step: localStep, score: localBest });
  }
  if (best < 4.5) return;
  const extend = (direction: number) => {
    const edges = [seed];
    let step = period, misses = 0;
    while (true) {
      const last = edges.at(-1)!;
      const target = last + direction * step;
      if (target < 5 || target >= n - 5) break;
      let peak = target, weight = 0;
      for (const p of peaks) {
        const distance = Math.abs(p - target) / step;
        if (distance > .35) continue;
        const r = Math.round(.4 * step);
        if (p < r || p+r >= n) continue;
        const strength = 1 - .5 * (signal[p - r] + signal[p + r]) / (signal[p] + .001);
        const merit = strength - 1.5 * distance * distance;
        if (merit > weight) { weight = merit; peak = p; }
      }
      if (weight < .075) {
        if (misses === 2) break;
        misses++;
        edges.push(target);
      } else {
        misses = 0;
        edges.push(peak);
        const count = Math.min(2, edges.length - 1);
        const local = Math.abs(peak - edges[edges.length - 1 - count]) / count;
        step = Math.max(7, Math.min(1.5 * period, .15 * step + .85 * local));
      }
    }
    return edges.slice(1, edges.length - misses);
  };
  const follow = () => {
    const lattice = [...extend(-1).reverse(), seed, ...extend(1)];
    if (lattice.length >= 14 && lattice.at(-1)! - lattice[0] >= n * .33) return lattice;
  };
  const primary = follow();
  if (primary || !tryAlternates) return primary;
  // A locally strong transition can terminate at a distorted band. Try
  // independent peaks from this same frame before a full model search.
  // Require the original span, transition and missing-edge thresholds.
  for (const candidate of candidates.sort((a,b) => b.score-a.score).slice(1, 5)) {
    seed = candidate.at;
    period = candidate.step;
    const lattice = follow();
    if (lattice) return lattice;
  }
}

export type SweepCarrier = { origin: number; pitch: number; span: number; drift: number };
export function uprightSweep(raster: Raster, tryAlternates = false, previous?: SweepCarrier) {
  const { w, h, pixels } = raster;
  if (w < 320 || h < 400) return;
  // Only use the ambient-field model on a raised pedestal. Preserve the
  // sparse and clipped-rail models for high-contrast dark-field images.
  const levels = [];
  for (let i = 0; i < pixels.length; i += 997) levels.push(pixels[i]);
  levels.sort((a, b) => a - b);
  if (levels[levels.length >> 2] < .16 * levels[Math.floor(.95 * levels.length)]) return;
  const carrier = carriers(raster);
  if (!carrier) return;
  const result = fitSweep(raster, carrier, tryAlternates);
  if (result || !previous || Math.abs(carrier.pitch-previous.pitch) > .12*previous.pitch ||
      Math.abs(carrier.origin-previous.origin) > .5*previous.span) return result;
  // A distorted sub-band may look like a strip edge. If the measured pitch
  // agrees, try the last observed aperture. Both clock and phase must be
  // measured again on this frame. Never carry forward a confidence or clock.
  if (carrier.span < .75*previous.span) {
    const retry = fitSweep(raster, { ...carrier, origin: previous.origin, span: previous.span }, true);
    if (retry) return retry;
  }
  // This is still the same resolved array. Without a clock it has no
  // observable cells. Avoid reinterpreting the blur as a sparse/compact grid.
  return "missing-clock" as const;
}

function fitSweep(raster: Raster, carrier: SweepCarrier, tryAlternates: boolean) {
  const { pixels, w, h } = raster;
  const { origin, drift, span, pitch } = carrier;
  const extent = Math.floor(.22 * span);
  const reach = extent + Math.abs(drift) * h/2 + 1;
  if (origin < reach || origin + reach >= w) return;
  // Sum the magnitude of opposite-side differences after integration.
  // Both dark-to-light and light-to-dark transitions vote for the clock.
  const stride = Math.max(1, Math.floor(extent / 80));
  const count = Math.floor(2 * extent / stride) + 1;
  // Every trial shifts a run of adjacent columns by the same integer.
  // Prefix sums let each run vote with two reads per row. Even 320
  // columns of five 8-bit differences fit comfortably in an Int32.
  const prefix = new Int32Array(h * (count + 1));
  for (let y = 5; y < h - 5; y++) {
    const start = y * w + Math.round(origin - extent + drift * (y - h / 2));
    let sum = 0;
    for (let i = 0; i < count; i++) {
      const p = start + i * stride;
      sum += Math.abs(pixels[p+w] + pixels[p+2*w] + pixels[p+3*w] + pixels[p+4*w] + pixels[p+5*w]
        - pixels[p-w] - pixels[p-2*w] - pixels[p-3*w] - pixels[p-4*w] - pixels[p-5*w]);
      prefix[(i+1)*h+y] = sum;
    }
  }
  let best = 0, shear = 0;
  const response = new Float64Array(h);
  const trial = new Float64Array(h);
  for (let step = -8; step <= 8; step++) {
    trial.fill(0);
    for (let i = 0; i < count;) {
      const shift = Math.round((i * stride - extent) * step / extent);
      const from = i * h + shift;
      do { i++; } while (i < count && Math.round((i * stride - extent) * step / extent) === shift);
      const to = i * h + shift;
      for (let y = 15; y < h - 15; y++) trial[y] += prefix[to + y] - prefix[from + y];
    }
    let score = 0;
    for (let y = Math.round(h * .23); y < h * .77; y++) score += (trial[y] - trial[y-4]) ** 2;
    if (score > best) { response.set(trial); shear = step / extent; best = score; }
  }
  const lattice = trackSweepClock(response, tryAlternates);
  if (!lattice) return;
  // Measure phase locally along the scan. Unwrap outwards from its center
  // to avoid a whole-carrier jump when a curved ridge crosses half a pitch.
  const band = 40, omega = 2 * Math.PI / pitch;
  // Adjacent phase windows overlap heavily. Sum each raster column once
  // per band, then query its complex Fourier prefix at either endpoint.
  const cos = new Float64Array(w), sin = new Float64Array(w);
  for (let x = 0; x < w; x++) {
    cos[x] = Math.cos(omega*x);
    sin[x] = Math.sin(omega*x);
  }
  const shifts: number[] = [];
  const real = new Float64Array((w+1)*Math.ceil(h/band));
  const imag = new Float64Array(real.length);
  function phase(j: number, cx: number, left: number, right: number) {
    const start = j*(w+1);
    const a = start + Math.max(0, Math.min(w, left));
    const b = start + Math.max(0, Math.min(w, right));
    const re = real[b]-real[a], im = imag[b]-imag[a];
    const c = Math.cos(cx*omega), s = Math.sin(cx*omega);
    return re === 0 && im === 0 ? 0 : Math.atan2(im*c-re*s, re*c+im*s) / omega;
  }
  const sums = new Uint16Array(w);
  for (let y = 0; y < h; y += band) {
    const j = y/band, start = j*(w+1);
    sums.fill(0);
    for (let k = y; k < Math.min(y + band, h); k += 2) {
      const p = k*w;
      for (let x = 0; x < w; x++) sums[x] += pixels[p+x];
    }
    for (let x = 0; x < w; x++) {
      real[start+x+1] = real[start+x] + sums[x]*cos[x];
      imag[start+x+1] = imag[start+x] + sums[x]*sin[x];
    }
    const cx = origin + drift * (y + band / 2 - h / 2);
    shifts.push(phase(j, cx, Math.ceil(cx-extent), Math.floor(cx+extent)+1));
  }
  const middle = shifts.length >> 1;
  for (const dir of [-1, 1]) {
    for (let j = middle + dir; j >= 0 && j < shifts.length; j += dir) {
      const previous = shifts[j - dir];
      shifts[j] += pitch * Math.round((previous - shifts[j]) / pitch);
    }
  }
  const curve = Float64Array.from({ length: h }, (_, y) => {
    const t = Math.max(0, Math.min(shifts.length - 1, y / band - .5));
    const j = Math.floor(t);
    return (1 - t + j) * shifts[j] + (t - j) * (shifts[j + 1] ?? 0) + drift * (y - h/2);
  });
  // A local phase estimate across neighboring carriers compensates
  // differential motion. Keep corrections small enough to preserve order.
  const blocks = Math.ceil(span / pitch / 6);
  const corrections: number[][] = [];
  for (let i = -blocks; i <= blocks; i++) {
    const dx = 3 * i * pitch;
    corrections.push(shifts.map((_, j) => {
      const cx = origin + dx + curve[Math.min(h - 1, j * band + band / 2)];
      return phase(j, cx, Math.ceil(cx-3*pitch), Math.ceil(cx+3*pitch));
    }));
  }
  function ridge(offset: number) {
    const u = Math.max(0, Math.min(2*blocks - .001, blocks - offset / (3*pitch)));
    const k = Math.floor(u);
    const local = corrections[k].map((v,j) => v + (corrections[k+1][j] - v) * (u-k));
    const result = new Float64Array(h);
    for (let y = 0; y < h; y++) {
      const t = Math.max(0, Math.min(local.length - 1, y / band - .5));
      const j = Math.floor(t);
      result[y] = offset - curve[y] - .65 * ((1 - t + j) * local[j] + (t - j) * (local[j + 1] ?? 0));
    }
    return result;
  }
  return { ...carrier, lattice, shear, ridge, knotStep: band / 2 };
}

// The valleys either side of a ridge estimate the ambient pedestal at
// this row, even through an illumination gradient along the scan.
export function sampleSweep({ pixels, w, low, high }: Raster & { low: number; high: number },
  indices: Int32Array, pitch: number, line: Float64Array) {
  const half = Math.round(pitch / 2);
  for (let y = 0; y < indices.length; y++) {
    const p = indices[y];
    if (p < 0) { line[y] = 0; continue; }
    const side = p % w >= half && p % w + half < w ? (pixels[p-half] + pixels[p+half]) / 2 : low;
    line[y] = (pixels[p] - side) / (high - low);
  }
}

// Quantiles of a trace's active interior follow the local pedestal and
// modulation. A small spread can also mean a uniformly lit (or dark) rail.
// In that case use the pooled reference rather than amplifying noise.
export function normalizeSweep(profiles: Float64Array[]) {
  const n = profiles[0].length, start = Math.floor(.22 * n), end = n - start;
  const values = new Float64Array(Math.ceil((end - start) / 4));
  const levels = profiles.map(line => {
    for (let j = 0; j < values.length; j++) values[j] = line[start + 4 * j];
    values.sort();
    return { low: values[Math.floor(.12 * values.length)], high: values[Math.floor(.88 * values.length)] };
  });
  const active = levels.filter(v => v.high - v.low > .05);
  if (!active.length) return;
  const black = median(active.map(v => v.low)), white = median(active.map(v => v.high));
  for (let i = 0; i < profiles.length; i++) {
    const { low, high } = levels[i];
    const local = high - low > Math.max(.05, .4 * (white - black));
    const offset = local ? low : black;
    const gain = 1 / Math.max(.05, (local ? high : white) - offset);
    const profile = profiles[i];
    for (let y = 0; y < n; y++) profile[y] = Math.min(1, Math.max(0, (profile[y] - offset) * gain));
  }
  return true;
}

// The global bright mask may barely change while the modulation shifts.
// Reacquire both axes if local differences move appreciably relative to
// their original energy. Keep a copy because the raster scratch is reused.
export function sweepGuard({ pixels, w, h }: Raster, pitch: number, center: number, span: number) {
  const d = Math.max(1, Math.round(pitch / 2));
  const left = Math.max(d, Math.floor(center - span * .23));
  const right = Math.min(w - d, Math.ceil(center + span * .23));
  // Average along each trace to suppress sensor noise without blurring
  // neighboring carriers. Slow drift accumulates against the original
  // acquisition even after many successive cache hits.
  const reference = new Int16Array(Math.ceil(h / 7) * Math.ceil((right-left) / 3));
  function contrast(a: Uint8Array, i: number) {
    let sum = 0;
    for (let k = i - 3*w; k <= i + 3*w; k += w) sum += 2*a[k] - a[k-d] - a[k+d];
    return sum;
  }
  const top = Math.round(h * .13), bottom = h * .87;
  let energy = 0, j = 0;
  for (let y = top; y < bottom; y += 7) {
    for (let x = left + (y % 3); x < right; x += 3) {
      const v = contrast(pixels, y*w + x);
      reference[j++] = v;
      energy += v*v;
    }
  }
  return (current: Raster) => {
    let error = 0, j = 0;
    for (let y = top; y < bottom; y += 7) {
      for (let x = left + (y % 3); x < right; x += 3) {
        const diff = contrast(current.pixels, y*w + x) - reference[j++];
        error += diff * diff;
      }
    }
    return energy > 0 && error < .14 * energy;
  };
}
