/** Clock evidence for distant optical strips with overlapping LED images. */
type StripRaster = { pixels: Uint8Array; w: number; h: number; low: number; high: number };
type StripEvidence = {
  pointX: Uint16Array; pointY: Uint16Array; pointWeight: Float64Array;
  points: number; cx: number; cy: number;
};
type ClockTrace = { profile: Float64Array; valid: Uint8Array; offset: number };

type DenseClock = { angle: number; pitch: number; phase: number };

// Long saturated rails contribute a great deal of edge energy but no
// modulated structure. Keep only evidence between the observed rails.
function intervalBetweenClippedRails(
  { pixels, w, h, high }: StripRaster,
  cx: number,
  cy: number,
  sin: number,
  cos: number,
): [number, number] | undefined {
  if (high < 255) return;
  const center = Math.ceil(Math.hypot(w, h));
  const seen = new Uint32Array(2 * center + 1), clipped = new Uint32Array(seen.length);
  for (let y = 0; y < h; y += 4) {
    for (let x = y / 4 % 4; x < w; x += 4) {
      const slot = Math.round(-(x - cx) * sin + (y - cy) * cos) + center;
      seen[slot]++;
      if (pixels[y * w + x] === 255) clipped[slot]++;
    }
  }
  let start = -1;
  const rails: [number, number][] = [];
  for (let i = 0; i <= seen.length; i++) {
    if (seen[i] > 16 && clipped[i] >= .3 * seen[i]) {
      if (start < 0) start = i;
    } else if (start >= 0) {
      if (i - start >= 6) rails.push([start - center, i - 1 - center]);
      start = -1;
    }
  }
  if (rails.length !== 2) return;
  return [rails[0][1] + 3, rails[1][0] - 3];
}

type ProjectedEdge = { x: number; y: number; weight: number };

function phaseSupportedSpan(clock: DenseClock, edges: ProjectedEdge[]): [number, number] | undefined {
  const width = Math.max(32, Math.round(10 * clock.pitch));
  const sin = Math.sin(clock.angle), cos = Math.cos(clock.angle);
  const frequency = 2 * Math.PI / clock.pitch;
  const blocks = new Map<number, { vote: number; total: number }>();
  for (const { x, y, weight } of edges) {
    const index = Math.floor((x * cos + y * sin) / width);
    const block = blocks.get(index) ?? { vote: 0, total: 0 };
    block.vote += weight * Math.cos((-x * sin + y * cos - clock.phase) * frequency);
    block.total += weight;
    blocks.set(index, block);
  }
  // Select a contiguous span where independent sections agree with the
  // transverse clock. Isolated repeats from bodywork cannot seed a strip.
  const supported = [...blocks].filter(([, v]) => v.vote >= .075 * v.total && v.vote >= 25)
    .sort(([a], [b]) => a - b);
  let vote = 0, bestVote = 0, start = 0, result: [number, number] | undefined;
  for (let i = 0; i < supported.length; i++) {
    if (i > 0 && supported[i][0] - supported[i - 1][0] > 2) {
      start = i;
      vote = 0;
    }
    vote += supported[i][1].vote;
    if (i - start >= 2 && vote > bestVote) {
      bestVote = vote;
      result = [(supported[start][0] - 1) * width, (supported[i][0] + 2) * width];
    }
  }
  return result;
}

type LocatedTransverseClock = {
  clock: DenseClock; lower: number; upper: number;
  cx: number; cy: number; observedAlong?: [number, number];
};

export function denseTransverseClock(raster: StripRaster, evidence: StripEvidence): LocatedTransverseClock | undefined {
  const { pixels, w, h, low, high } = raster;
  const { points, pointX, pointY, pointWeight, cx, cy } = evidence;
  if (points < 300) return;

  // The foreground must have a narrow optical strip. A whole-image gradient
  // tensor can be nearly isotropic when most edges are between short chips.
  let xx = 0, xy = 0, yy = 0;
  const stride = Math.max(1, Math.ceil(points / 12000));
  for (let i = 0; i < points; i += stride) {
    const x = pointX[i] - cx, y = pointY[i] - cy, weight = pointWeight[i];
    xx += weight * x * x;
    xy += weight * x * y;
    yy += weight * y * y;
  }
  const spread = Math.hypot(xx - yy, 2 * xy);
  const initial = .5 * Math.atan2(2 * xy, xx - yy);
  const sin = Math.sin(initial), cos = Math.cos(initial);
  const betweenRails = intervalBetweenClippedRails(raster, cx, cy, sin, cos);
  if (!betweenRails && spread < .6 * (xx + yy)) return;
  const projected: number[] = [];
  for (let i = 0; i < points; i += stride) projected.push(-(pointX[i] - cx) * sin + (pointY[i] - cy) * cos);
  projected.sort((a, b) => a - b);
  const quantile = (q: number) => projected[Math.floor(q * (projected.length - 1))];
  const [lower, upper] = betweenRails ?? [quantile(.01), quantile(.99)];
  const [innerLower, innerUpper] = betweenRails ?? [quantile(.09), quantile(.91)];
  if (innerUpper - innerLower < 24 || innerUpper - innerLower > Math.min(w, h) / 2) return;

  // Adjacent illuminated LEDs can merge into the same bright ridge. Sample
  // absolute cross-strip edges instead of treating a merged ridge as one LED.
  const acrossX = Math.abs(sin) >= Math.abs(cos);
  const edges: ProjectedEdge[] = [];
  const contrast = betweenRails ? 8 : Math.max(8, .07 * (high - low));
  const sweepOffset = acrossX ? w : 1;
  const sampleEdge = (at: number) => pixels[at + (acrossX ? 1 : w)] - pixels[at];
  const rowStep = acrossX ? 5 : 1, columnStep = acrossX ? 1 : 5;
  for (let y = 0; y < h - 1; y += rowStep) {
    for (let x = 0; x < w - 1; x += columnStep) {
      const u = x + (acrossX ? .5 : 0) - cx, v = y + (acrossX ? 0 : .5) - cy;
      const transverse = -u * sin + v * cos;
      if (transverse < innerLower || transverse > innerUpper) continue;
      const at = y * w + x;
      let weight = Math.abs(sampleEdge(at));
      const position = acrossX ? y : x, limit = acrossX ? h : w;
      if (betweenRails && position >= 3 && position + 4 < limit) {
        let smoothed = 0;
        for (let off = -3; off <= 3; off++) smoothed += (4 - Math.abs(off)) * sampleEdge(at + off * sweepOffset);
        weight = Math.min(32, Math.abs(smoothed) / 16);
      }
      if (weight >= contrast) edges.push({ x: u, y: v, weight });
    }
  }
  if (edges.length < 96) return;

  const subpixels = 4;
  const sweep = 32;
  const step = Math.PI / 1440;
  const padding = Math.ceil(Math.hypot(w, h) * Math.sin(sweep * step)) + 16;
  const origin = Math.floor(innerLower - padding);
  const length = Math.ceil((innerUpper + padding - origin) * subpixels);
  const bins = new Float64Array(length), band = new Float64Array(length);
  const minLag = 3 * subpixels, maxLag = 12 * subpixels;
  const corr = new Float64Array(3 * maxLag + 5);
  let best: (DenseClock & { score: number }) | undefined;
  const alignment = (angle: number, pitch: number) => {
    let real = 0, imaginary = 0, total = 0;
    const s = Math.sin(angle), c = Math.cos(angle), frequency = 2 * Math.PI / pitch;
    for (const { x, y, weight } of edges) {
      const phase = (-x * s + y * c) * frequency;
      real += weight * Math.cos(phase);
      imaginary += weight * Math.sin(phase);
      total += weight;
    }
    if (Math.hypot(real, imaginary) >= (betweenRails ? .055 : .23) * total) {
      return Math.atan2(imaginary, real) / frequency;
    }
  };

  for (let trial = -sweep; trial <= sweep; trial++) {
    const angle = initial + trial * step;
    const sin = Math.sin(angle), cos = Math.cos(angle);
    bins.fill(0);
    let lower = length, upper = 0;
    for (const { x, y, weight } of edges) {
      const index = Math.round(((-x * sin + y * cos) - origin) * subpixels);
      bins[index] += weight;
      lower = Math.min(lower, index);
      upper = Math.max(upper, index);
    }
    // Subtract slow envelope variation. The short filter smooths binning
    // quantization while retaining transitions down to 3 native pixels.
    band.fill(0);
    let mean = 0;
    for (let i = lower - 12; i < lower + 12; i++) mean += bins[i];
    let energy = 0;
    for (let i = lower; i <= upper; i++) {
      band[i] = (bins[i - 4] + 2 * bins[i - 3] + 3 * bins[i - 2] + 4 * bins[i - 1] + 5 * bins[i] +
        4 * bins[i + 1] + 3 * bins[i + 2] + 2 * bins[i + 3] + bins[i + 4]) / 25 - mean / 24;
      energy += band[i] * band[i];
      mean += bins[i + 12] - bins[i - 12];
    }
    if (!energy) continue;
    for (let lag = minLag - 1; lag < corr.length; lag++) {
      let product = 0;
      for (let i = lower; i <= upper - lag; i++) product += band[i] * band[i + lag];
      corr[lag] = product / energy;
    }
    for (let lag = minLag; lag <= maxLag; lag++) {
      if (corr[lag] <= corr[lag - 1] || corr[lag] < corr[lag + 1]) continue;
      const score = Math.min(corr[lag], corr[2 * lag], corr[3 * lag]);
      if (score < (betweenRails ? .32 : .56) || (best && score <= best.score)) continue;
      // Refine the pitch using the first three repeat peaks. Rounding an
      // imaged 6.06-pixel pitch to 6 would again accumulate transverse drift.
      let period = 0;
      for (let repeat = 1; repeat <= 3; repeat++) {
        const center = repeat * lag;
        let peak = center;
        for (let j = center - repeat; j <= center + repeat; j++) if (corr[j] > corr[peak]) peak = j;
        const before = corr[peak - 1], value = corr[peak], after = corr[peak + 1];
        const curve = before - 2 * value + after;
        const refine = curve < 0 ? Math.max(-.5, Math.min(.5, (before - after) / (2 * curve))) : 0;
        period += repeat * (peak + refine);
      }
      const pitch = period / (14 * subpixels);
      // Require repeated lags and phase agreement. A stronger alias may
      // match the lags yet fail to align transitions from different rows.
      const phase = alignment(angle, pitch);
      if (phase !== undefined) best = { angle, pitch, phase, score };
    }
  }
  if (!best) return;
  const observedAlong = betweenRails ? phaseSupportedSpan(best, edges) : undefined;
  if (betweenRails && !observedAlong) return;
  return { clock: best, lower, upper, observedAlong, cx, cy };
}

// Dense strips can have a changing light ceiling along the sweep. Estimate
// it from the upper part of the observed cross-section, with a contrast floor
// so uniformly dark sections do not promote read noise.
export type DenseLevels = { high: Float64Array; pedestal?: Float64Array };

export function denseClockLevels(profiles: Float64Array[], glare = false): DenseLevels {
  const candidates = new Float64Array(profiles.length);
  const high = new Float64Array(profiles[0].length);
  const pedestal = glare ? new Float64Array(high.length) : undefined;
  const rank = Math.floor(.85 * (profiles.length - 1));
  const lowerRank = Math.floor(.15 * (profiles.length - 1));
  for (let i = 0; i < high.length; i++) {
    for (let row = 0; row < profiles.length; row++) candidates[row] = profiles[row][i];
    candidates.sort();
    high[i] = candidates[rank];
    if (pedestal) pedestal[i] = candidates[lowerRank];
  }
  // A dark run on every trace supplies no local white reference. Bound
  // normalization by the brighter part of this sweep so ambient pedestal
  // does not turn such a run into a row of illuminated chips.
  const ordered = glare ? high.filter(level => level >= .16).sort() : high.slice().sort();
  const reference = ordered[Math.floor(.75 * (ordered.length - 1))] ?? 0;
  const floor = Math.max(.16, .6 * reference);
  for (let i = 0; i < high.length; i++) {
    if (pedestal) pedestal[i] = Math.min(.55 * reference, pedestal[i]);
    high[i] = Math.max(floor, high[i]);
  }
  return { high, pedestal };
}

export function normalizeDenseProfile(source: Float64Array, { high, pedestal }: DenseLevels, target: Float64Array) {
  for (let i = 0; i < source.length; i++) {
    const floor = pedestal?.[i] ?? 0;
    target[i] = Math.max(0, Math.min(1, (source[i] - floor) / Math.max(.16, high[i] - floor)));
  }
  return target;
}

export type LongitudinalClock = { lattice: number[]; phase: (offset: number) => number };

export function opposingTransitionClock(
  traces: ClockTrace[],
  transversePitch: number,
  firstSample: number,
  lastSample: number,
  levels: DenseLevels,
): LongitudinalClock | undefined {
  const n = traces[0].profile.length;
  const radius = Math.max(1, Math.min(3, Math.round(transversePitch / 2)));
  const smooth = 2;
  const normalized = new Float64Array(n);
  const differences = traces.map(({ profile, valid }) => {
    const signal = new Float64Array(n);
    normalizeDenseProfile(profile, levels, normalized);
    for (let i = radius + smooth; i < n - radius - smooth; i++) {
      if (!valid[i - radius - smooth] || !valid[i + radius + smooth]) continue;
      for (let k = -smooth; k <= smooth; k++) signal[i] += normalized[i + radius + k] - normalized[i - radius + k];
      signal[i] /= 2 * smooth + 1;
    }
    return signal;
  });

  const candidates = new Map<number, { pitch: number; score: number; slope: number; signal: Float64Array }>();
  const response = new Float64Array(n);
  const band = new Float64Array(n);
  const firstLag = Math.max(3, Math.floor(transversePitch * .6));
  const lastLag = Math.min(64, Math.floor(n / 8));
  const lags = new Float64Array(2 * lastLag + 2);
  for (let step = -6; step <= 6; step++) {
    const slope = step * .02;
    for (let i = firstSample; i < lastSample; i++) {
      let rise = 0, fall = 0;
      for (let row = 0; row < traces.length; row++) {
        const delta = differences[row][Math.round(i + slope * traces[row].offset)] ?? 0;
        rise += Math.max(0, delta - .04);
        fall += Math.max(0, -delta - .04);
      }
      // A lamp or a change in illumination moves many tracks in one
      // direction. A common data boundary has independent opposing edges.
      response[i] = Math.min(rise, fall);
    }
    const window = 48;
    let sum = 0, energy = 0;
    for (let i = 0; i < window / 2; i++) sum += response[i] ?? 0;
    for (let i = 0; i < n; i++) {
      band[i] = response[i] - sum / window;
      energy += band[i] * band[i];
      sum += (response[i + window / 2] ?? 0) - (response[i - window / 2] ?? 0);
    }
    if (energy < 1) continue;
    for (let lag = firstLag - 1; lag < lags.length; lag++) {
      let product = 0;
      for (let i = 0; i < n - lag; i++) product += band[i] * band[i + lag];
      lags[lag] = product / energy;
    }
    for (let lag = firstLag; lag <= lastLag; lag++) {
      if (lags[lag] <= lags[lag - 1] || lags[lag] < lags[lag + 1]) continue;
      const score = Math.min(lags[lag], lags[2 * lag]);
      if (score < .24 || score <= (candidates.get(lag)?.score ?? 0)) continue;
      candidates.set(lag, { pitch: lag, score, slope, signal: band.slice() });
    }
  }
  let best: { clock: LongitudinalClock; score: number } | undefined;
  for (const candidate of candidates.values()) {
    const fit = fitOpposingTransitionPeaks(candidate.signal, candidate.pitch);
    if (!fit) continue;
    // Record how much independent edge energy the candidate explains. A
    // high harmonic can correlate well while skipping every other boundary.
    const score = candidate.score * fit.support;
    if (!best || score > best.score) best = { score, clock: {
      lattice: fit.lattice, phase: offset => candidate.slope * offset,
    } };
  }
  return best?.clock;
}

function fitOpposingTransitionPeaks(signal: Float64Array, pitch: number) {
  const n = signal.length;
  const peakLevel = Math.max(...signal);
  const peaks: number[] = [];
  for (let i = 1; i < n - 1; i++) {
    if (signal[i] >= .20 * peakLevel && signal[i] >= signal[i - 1] && signal[i] > signal[i + 1]) peaks.push(i);
  }
  // Link observed transitions over a slowly varying period. Isolated strong
  // peaks and half-period shoulders cannot establish a lattice.
  const scores = new Float64Array(peaks.length);
  const previous = new Int32Array(peaks.length).fill(-1);
  let end = -1;
  for (let i = 0; i < peaks.length; i++) {
    const weight = signal[peaks[i]] / peakLevel;
    scores[i] = weight;
    for (let j = i - 1; j >= 0; j--) {
      const gap = peaks[i] - peaks[j];
      const count = Math.round(gap / pitch);
      if (count > 4) break;
      const error = Math.abs(gap / count - pitch) / pitch;
      if (count < 1 || error > .25) continue;
      const score = scores[j] + weight - .15 * (count - 1) - error;
      if (score > scores[i]) { scores[i] = score; previous[i] = j; }
    }
    if (end < 0 || scores[i] > scores[end]) end = i;
  }
  const supported: number[] = [];
  for (let i = end; i >= 0; i = previous[i]) supported.push(peaks[i]);
  if (supported.length < 8) return;
  supported.reverse();
  const lattice = [supported[0]];
  for (let i = 1; i < supported.length; i++) {
    const a = supported[i - 1], b = supported[i], count = Math.max(1, Math.round((b - a) / pitch));
    for (let k = 1; k <= count; k++) lattice.push(a + (b - a) * k / count);
  }
  const inliers = supported.reduce((sum, peak) => sum + signal[peak], 0);
  const total = peaks.reduce((sum, peak) => sum + signal[peak], 0);
  return { lattice, support: inliers / total };
}

