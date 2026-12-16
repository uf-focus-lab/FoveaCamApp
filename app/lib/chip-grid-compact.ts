/** A bounded two-axis clock for compact strips whose adjacent LED images overlap. */
type CompactRaster = { pixels: Uint8Array; w: number; h: number; low: number; high: number };
type ProjectedEdge = { x: number; y: number; weight: number };

type StripBounds = { left: number; top: number; right: number; bottom: number };

function compactBrightStrip({ pixels, w, h, low, high }: CompactRaster): StripBounds | undefined {
  const tile = 4, columns = Math.floor(w / tile), rows = Math.floor(h / tile);
  const mask = new Uint8Array(columns * rows);
  const threshold = (low + .28 * (high - low)) * tile * tile;
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < columns; x++) {
      let sum = 0;
      for (let iy = 0; iy < tile; iy++) for (let ix = 0; ix < tile; ix++) {
        sum += pixels[(tile * y + iy) * w + tile * x + ix];
      }
      if (sum > threshold) mask[y * columns + x] = 1;
    }
  }
  let best: { bounds: StripBounds; area: number } | undefined;
  const stack: number[] = [];
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i]) continue;
    let left = columns, right = 0, top = rows, bottom = 0, area = 0;
    mask[i] = 0;
    stack.push(i);
    while (stack.length) {
      const slot = stack.pop()!;
      const x = slot % columns, y = Math.floor(slot / columns);
      left = Math.min(left, x); right = Math.max(right, x);
      top = Math.min(top, y); bottom = Math.max(bottom, y);
      area++;
      for (const next of [x > 0 ? slot - 1 : -1, x + 1 < columns ? slot + 1 : -1, slot - columns, slot + columns]) {
        if (!mask[next]) continue;
        mask[next] = 0;
        stack.push(next);
      }
    }
    const width = right - left + 1, height = bottom - top + 1;
    const small = Math.min(width, height), large = Math.max(width, height);
    // This branch is for a compact projected strip with enough two-axis
    // extent for independent chip evidence. Exclude single lamp rails and
    // regions reaching over most of the image.
    if (small < 12 || large > 3.5 * small || width > columns / 2 || height > rows / 2 ||
        area < .45 * width * height || area <= (best?.area ?? 0)) continue;
    best = { area, bounds: { left: tile * left, top: tile * top, right: tile * (right + 1), bottom: tile * (bottom + 1) } };
  }
  return best?.bounds;
}

type PeriodEvidence = { pitch: number; score: number };

function spectralEdgeClock(
  edges: ProjectedEdge[],
  baseAngle: number,
  extent: number,
  pitchRange: [number, number],
): PeriodEvidence | undefined {
  if (edges.length < 100) return;
  // Search a band of physical frequencies on the projected edge profile.
  // Capping each derivative vote keeps a saturated rim from fixing phase.
  const bins = new Float64Array(8 * extent + 1);
  const frequencyMin = 1 / pitchRange[1], frequencyStep = .002;
  const frequencyCount = Math.floor((1 / pitchRange[0] - frequencyMin) / frequencyStep);
  const patterns = Array.from({ length: frequencyCount }, (_, k) => {
    const f = frequencyMin + frequencyStep * k;
    const cosine = new Float64Array(bins.length), sine = new Float64Array(bins.length);
    for (let i = 0; i < bins.length; i++) {
      const phase = 2 * Math.PI * f * (i / 4 - extent);
      cosine[i] = Math.cos(phase); sine[i] = Math.sin(phase);
    }
    return { f, cosine, sine };
  });
  const total = edges.reduce((sum, edge) => sum + edge.weight, 0);
  let best: PeriodEvidence | undefined;
  const measurements = new Float64Array(frequencyCount);
  for (let step = -24; step <= 24; step++) {
    const angle = baseAngle + step * Math.PI / 1440;
    const s = Math.sin(angle), c = Math.cos(angle);
    bins.fill(0);
    let lower = bins.length, upper = 0;
    for (const { x, y, weight } of edges) {
      const bin = Math.round(4 * (extent - x * s + y * c));
      bins[bin] += weight;
      lower = Math.min(lower, bin); upper = Math.max(upper, bin);
    }
    for (let k = 0; k < patterns.length; k++) {
      const { cosine, sine } = patterns[k];
      let re = 0, im = 0;
      for (let i = lower; i <= upper; i++) {
        re += bins[i] * cosine[i];
        im += bins[i] * sine[i];
      }
      measurements[k] = Math.hypot(re, im) / total;
    }
    for (let k = 1; k < measurements.length - 1; k++) {
      const score = measurements[k];
      if (score < .13 || score <= measurements[k - 1] || score < measurements[k + 1] ||
          (best && score <= best.score)) continue;
      const fraction = .5 * (measurements[k - 1] - measurements[k + 1]) /
        (measurements[k - 1] - 2 * score + measurements[k + 1]);
      const frequency = patterns[k].f + fraction * frequencyStep;
      best = { pitch: 1 / frequency, score };
    }
  }
  return best;
}

type ClockEdge = { at: number; across: number; weight: number; sign: number };
type OrthogonalDomain = { width: number; height: number; pixel: (x: number, y: number) => number };

function edgeSamples({ width, height, pixel }: OrthogonalDomain, transverse: boolean) {
  const edges: ClockEdge[] = [];
  const rowLength = transverse ? width : height, lines = transverse ? height : width;
  const threshold = transverse ? 8 : 7;
  const delta = (at: number, across: number) => {
    let change = 0;
    for (let j = -1; j <= 1; j++) {
      const o = Math.min(lines - 1, Math.max(0, across + j));
      change += transverse ? pixel(at + 1, o) - pixel(at, o) : pixel(o, at + 1) - pixel(o, at);
    }
    return change / 3;
  };
  for (let across = 0; across < lines; across++) {
    let before = Math.abs(delta(0, across));
    let center = delta(1, across);
    for (let at = 1; at < rowLength - 2; at++) {
      const after = delta(at + 1, across), mag = Math.abs(center), next = Math.abs(after);
      if (mag >= threshold && mag >= before && mag > next) {
        const interp = .5 * (before - next) / (before - 2 * mag + next);
        edges.push({ at: at + .5 + Math.max(-.5, Math.min(.5, interp)), across,
          weight: Math.min(22, mag), sign: Math.sign(center) });
      }
      before = mag;
      center = after;
    }
  }
  return edges;
}

type LocatedEdge = { at: number; across: number; along: number; weight: number };

function transverseSeed(edges: ClockEdge[], width: number, height: number): number | undefined {
  let best: PeriodEvidence | undefined;
  const extent = Math.ceil(Math.hypot(width, height) / 2);
  for (const start of [0, height * .225, height * .45]) {
    const sample = edges.filter(e => e.across >= start && e.across < start + .55 * height)
      .map(e => ({ x: e.at - width / 2, y: e.across - height / 2, weight: e.weight }));
    const clock = spectralEdgeClock(sample, -Math.PI / 2, extent, [3.05, 5]);
    if (clock && (!best || clock.score > best.score)) best = clock;
  }
  return best?.pitch;
}

function alongSeed(edges: ClockEdge[], width: number, height: number): number | undefined {
  const gaps: number[] = [];
  let previous: ClockEdge | undefined;
  for (const e of edges) {
    if (previous && previous.across === e.across && previous.sign !== e.sign &&
        Math.min(previous.weight, e.weight) >= 12 && Math.abs(e.across - width / 2) < .38 * width) {
      const middle = (e.at + previous.at) / 2, gap = e.at - previous.at;
      if (Math.abs(middle - height / 2) < .285 * height && gap > 3.15 && gap < 4.8) gaps.push(gap);
    }
    previous = e;
  }
  if (gaps.length < 30) return;
  return median(gaps);
}

const median = (values: number[]) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];

/** Recover shear independently in the two axes from locally coherent edges. */
function phaseAxes(edges: LocatedEdge[], seed: number, height: number, transverse: boolean) {
  const pitches: number[] = [], slopes: number[] = [], scores: number[] = [];
  for (let center = 20; center < height - 20; center += 12) {
    const local = edges.filter(e => Math.abs(e.along - center) < 24);
    if (local.length < 75) continue;
    const weight = local.reduce((sum, e) => sum + e.weight, 0);
    let best = { pitch: seed, slope: 0, score: 0 };
    const tolerance = transverse ? .06 : .07;
    const real = new Float64Array(31), imaginary = new Float64Array(31);
    for (let pitch = seed * (1 - tolerance); pitch < seed * (1 + tolerance); pitch += .025) {
      const frequency = 2 * Math.PI / pitch;
      real.fill(0);
      imaginary.fill(0);
      for (const e of local) {
        // Evaluate evenly spaced shear hypotheses using a complex rotation.
        const delta = -.004 * frequency * (transverse ? e.across - center : e.across);
        const angle = frequency * e.at - 15 * delta;
        let re = Math.cos(angle) * e.weight, im = Math.sin(angle) * e.weight;
        const c = Math.cos(delta), s = Math.sin(delta);
        for (let step = 0; step < real.length; step++) {
          real[step] += re;
          imaginary[step] += im;
          const next = c * re - s * im;
          im = s * re + c * im;
          re = next;
        }
      }
      for (let step = 0; step < real.length; step++) {
        const score = Math.hypot(real[step], imaginary[step]) / weight;
        if (score > best.score) best = { pitch, slope: .004 * (step - 15), score };
      }
    }
    pitches.push(best.pitch);
    slopes.push(best.slope);
    scores.push(best.score);
  }
  if (pitches.length < 7 || median(scores) < .17) return;
  return { pitch: median(pitches), slope: median(slopes) };
}

/** Continue the transverse phase along the sweep without inserting carriers. */
function trackPhase(edges: LocatedEdge[], pitch: number, slope: number, height: number, bandwidth: number) {
  const phases: number[] = [];
  const center = (height - 1) / 2, frequency = 2 * Math.PI / pitch;
  const phasor = edges.map(e => {
    const phase = frequency * (e.at - slope * (e.across - center));
    return { along: e.along, re: e.weight * Math.cos(phase), im: e.weight * Math.sin(phase), weight: e.weight };
  });
  for (let at = 8; at < height - 8; at += 4) {
    let re = 0, im = 0, total = 0;
    for (const e of phasor) {
      const distance = (e.along - at) / bandwidth;
      if (Math.abs(distance) > 4) continue;
      const gauss = Math.exp(-.5 * distance * distance);
      re += gauss * e.re;
      im += gauss * e.im;
      total += gauss * e.weight;
    }
    const previous = phases.at(-1);
    let phase = Math.atan2(im, re) / frequency;
    if (previous !== undefined) {
      phase += Math.round((previous - phase) / pitch) * pitch;
      if (Math.hypot(re, im) < .055 * total) phase = previous;
    }
    phases.push(phase);
  }
  if (phases.length < 3) return;
  return (at: number) => {
    const i = Math.min(phases.length - 1, Math.max(0, (at - 8) / 4));
    const k = Math.floor(i);
    const phase = phases[k] + (i - k) * ((phases[k + 1] ?? phases[k]) - phases[k]);
    return phase + (at - center) * slope;
  };
}

function cellPeriod(
  { width, height, pixel }: OrthogonalDomain,
  pitch: number,
  shift: (at: number) => number,
  shear: number,
  seed: number,
) {
  const positions = Array.from({ length: 4 * (height - 8) }, (_, i) => 4 + i / 4);
  const first = 2, last = Math.floor(width / pitch) - 2;
  const signal = new Float64Array(positions.length);
  const sample = (x: number, y: number) => {
    if (x < 0 || x >= width - 1 || y < 0 || y >= height - 1) return 0;
    const ix = Math.floor(x), iy = Math.floor(y), fx = x - ix, fy = y - iy;
    const top = pixel(ix, iy) * (1 - fx) + pixel(ix + 1, iy) * fx;
    const bottom = pixel(ix, iy + 1) * (1 - fx) + pixel(ix + 1, iy + 1) * fx;
    return top * (1 - fy) + bottom * fy;
  };
  const crossCenter = (width - 1) / 2;
  for (let i = 1; i < positions.length - 1; i++) {
    const fixedAt = positions[i];
    const before = positions[i - 1], after = positions[i + 1];
    let rise = 0, fall = 0;
    for (let k = first; k <= last; k++) {
      const center = (k + .5) * pitch + shift(fixedAt);
      if (center < 3 || center >= width - 3) continue;
      const xb = (k + .5) * pitch + shift(before), xa = (k + .5) * pitch + shift(after);
      const yb = before + (xb - crossCenter) * shear, ya = after + (xa - crossCenter) * shear;
      const delta = sample(xa, ya) - sample(xb, yb);
      rise += Math.max(0, delta); fall += Math.max(0, -delta);
    }
    signal[i] = Math.min(rise, fall);
  }
  // Remove the broad brightness envelope and fit one longitudinal clock.
  // Unwrapping a separate phase down the scan can add or remove whole cells.
  const window = 64;
  const weights = Array.from({ length: 2 * window + 1 }, (_, i) => Math.exp(-.5 * ((i - window) / 16) ** 2));
  const detrended = signal.map((value, i) => {
    let sum = 0, total = 0;
    for (let j = -window; j <= window; j++) {
      const at = i + j;
      if (at < 0 || at >= signal.length) continue;
      sum += signal[at] * weights[j + window];
      total += weights[j + window];
    }
    return value - sum / total;
  });
  const mass = detrended.reduce((sum, v) => sum + Math.abs(v), 0);
  if (!mass) return;
  let best: { pitch: number; phase: number; coherence: number } | undefined;
  for (let p = seed * .93; p <= seed * 1.07; p += .002) {
    let re = 0, im = 0;
    const frequency = 2 * Math.PI / p;
    for (let i = 0; i < positions.length; i++) {
      const angle = positions[i] * frequency;
      re += detrended[i] * Math.cos(angle);
      im += detrended[i] * Math.sin(angle);
    }
    const coherence = Math.hypot(re, im) / mass;
    if (!best || coherence > best.coherence) best = { pitch: p, phase: Math.atan2(im, re) / frequency, coherence };
  }
  if (best && best.coherence >= .10) return best;
}

export function compactStripClock(raster: CompactRaster) {
  const bounds = compactBrightStrip(raster);
  if (!bounds) return;
  const { pixels, w } = raster;
  const pad = 8;
  const left = bounds.left + pad, top = bounds.top + pad;
  const right = bounds.right - pad, bottom = bounds.bottom - pad;
  const vertical = bottom - top >= right - left;
  const domain: OrthogonalDomain = {
    width: vertical ? right - left : bottom - top,
    height: vertical ? bottom - top : right - left,
    pixel: vertical ? (x, y) => pixels[(top + y) * w + left + x] :
      (x, y) => pixels[(top + x) * w + left + y],
  };
  if (domain.width < 45 || domain.height < 65) return;
  const crossEdges = edgeSamples(domain, true), alongEdges = edgeSamples(domain, false);
  const crossSeed = transverseSeed(crossEdges, domain.width, domain.height);
  const rowSeed = alongSeed(alongEdges, domain.width, domain.height);
  if (!crossSeed || !rowSeed) return;
  const crossCenter = (domain.width - 1) / 2;
  const compact = crossEdges.filter(e => Math.abs(e.at - crossCenter) < .38 * domain.width)
    .map(e => ({ at: e.at, across: e.across, along: e.across, weight: e.weight }));
  const rows = alongEdges.filter(e => Math.abs(e.across - crossCenter) < .38 * domain.width)
    .map(e => ({ at: e.at, across: e.across - crossCenter, along: e.at, weight: e.weight }));
  const across = phaseAxes(compact, crossSeed, domain.height, true);
  const along = phaseAxes(rows, rowSeed, domain.height, false);
  if (!across || !along || domain.width / across.pitch < 14) return;
  const shift = trackPhase(compact, across.pitch, across.slope, domain.height, 2 * along.pitch);
  if (!shift) return;
  const period = cellPeriod(domain, across.pitch, shift, along.slope, rowSeed);
  if (!period) return;
  return { vertical, left, top, width: domain.width, height: domain.height,
    transversePitch: across.pitch, shift, along: period, shear: along.slope };
}
