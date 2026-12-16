/** Preliminary optical grid inference. Values are whiteness estimates, not payload bits. */
export type GridPoint = { x: number; y: number };
export type LinearDecoderAlgorithm = "adaptive" | "original";
export type ChipSampling = {
  /** Adaptive sweeps store a path knot every sweepStep raster rows. */
  sweepStep?: number;
  boundaries: number[];
  sigma: number;
  pathStart?: number;
  before?: GridPoint[];
  after?: GridPoint[];
  inputRange?: [number,number];
};
export type ChipGridRow = {
  sampling?: ChipSampling;
  sourceTrace?: number;
  reversedCells?: boolean;
  confidences: number[];
  /** False marks insufficient observed support, never measured black. */
  valid?: boolean[];
  /** Fraction of inferred cell area inside the camera; geometry remains available below 50%. */
  visibleFractions?: number[];
  latticeRow?: number;
  /** Original longitudinal cell index after image-coordinate transposition. */
  sourceColumn?: number;
  pitches: number[];
  minChipPx: number;
  quality: number;
  /** True when this trace continues beyond the camera frame. */
  clipped?: boolean;
  /** Source profile interval; keeps disjoint visible arcs separate. */
  sourceRange?: [number, number];
  path?: { x: number; y: number }[];
  /** True only when the clock has not been extended to the visible domain. */
  unknownEnds?: boolean;
};
export type ChipGridReadout = {
  /** Original fitted trace rows, before image-coordinate orientation. */
  traceRows?: ChipGridRow[];
  geometry?: { sampling?: { path: GridPoint[]; lower: GridPoint[]; upper: GridPoint[]; positions: number[]; circular: boolean }; traceOrder?: number[]; matrixOrientation?: "camera"; transposed?: boolean; kind: "linear" | "annular"; width: number; height: number; axis?: { x: number; y: number }; origin?: { x: number; y: number }; boundaries?: number[]; transverseSpacing?: number; domain: "camera-intersections" | "observed-arcs" };
  /** True only when cells share one inferred lattice and source clock. */
  aligned?: boolean;
  status: 'resolved' | 'ambiguous' | 'unresolved';
  reason?: string;
  rows: ChipGridRow[];
  quality: number;
};
const clamp = (v: number) => Math.max(0, Math.min(1, v));
const median = (a: number[]) => a.slice().sort((a,b)=>a-b)[Math.floor(a.length/2)] ?? 0;

/** Infer a locally stretched clock from transitions. Without a known clock,
 * repeated equal symbols are not identifiable; the result explicitly remains
 * ambiguous when there is insufficient evidence for a fundamental pitch. */
export function decodeChipProfile(profile: ArrayLike<number>, options: {
  sigma?: number; minChipPx?: number; circular?: boolean;
  /** Independent optical calibration in profile samples per chip, if measured. */
  pitch?: number;
  /** Zero means unobserved, never a measured black chip. */
  valid?: ArrayLike<number>;
  clipped?: boolean;
  levels?: { low: number; high: number };
  extendVisible?: boolean;
} = {}): ChipGridReadout {
  const n = profile.length;
  if (options.valid && Array.from(options.valid).some(v => !v)) {
    // No circular closure or calibrated pitch across missing camera data.
    // Decode only independently observable interiors, retaining their locations.
    const rows: ChipGridRow[] = [];
    const spans:[number,number][]=[];
    let start=0;
    while(start<n){
      while(start<n&&!options.valid[start])start++;
      let end=start;while(end<n&&options.valid[end])end++;
      if(end>start)spans.push([start,end]);start=end+1;
    }
    // Angle zero is a coordinate seam, not a gap in camera evidence. Join its
    // two observed pieces before fitting one local clock; hidden arcs stay split.
    if(options.circular&&spans.length>1&&spans[0][0]===0&&spans.at(-1)![1]===n){
      const first=spans.shift()!,last=spans.pop()!;spans.push([last[0],n+first[1]]);
    }
    for(const [start,end] of spans){
      const part=decodeChipProfile(Array.from({length:end-start},(_,i)=>profile[(start+i)%n]),{
        sigma:options.sigma,minChipPx:options.minChipPx,clipped:true,levels:options.levels,extendVisible:options.extendVisible,
      });
      rows.push(...part.rows.map(row=>({...row,sourceRange:[start,end] as [number,number],sampling:row.sampling?{...row.sampling,boundaries:row.sampling.boundaries.map(v=>v+start),inputRange:[start,end] as [number,number]}:undefined})));
    }
    return {status: rows.length ? 'ambiguous' : 'unresolved', reason:'Trace clipped by camera bounds; only observed interiors are shown.', rows, quality: rows.length ? Math.min(...rows.map(r=>r.quality)) : 0};
  }
  const empty = (reason: string): ChipGridReadout => ({status:'unresolved',reason,rows:[],quality:0});
  if(n < 16) return empty('trace too short');
  const sorted = Array.from(profile).sort((a,b)=>a-b);
  const lo = options.levels?.low ?? sorted[Math.floor(n*.05)], hi = options.levels?.high ?? sorted[Math.floor(n*.95)];
  if(hi-lo < .06) return empty('no chip contrast');
  const y = Array.from(profile, v=>clamp((v-lo)/(hi-lo)));
  const edges: number[] = [];
  let state = y[0] > .5;
  for(let i=1;i<n;i++) {
    if(state ? y[i]<.4 : y[i]>.6) {
      let j=i;
      while(j>0 && (state ? y[j]<.5 : y[j]>.5)) j--;
      const d=y[j+1]-y[j];
      edges.push(j+(d ? (.5-y[j])/d : .5)); state=!state;
    }
  }
  if (options.circular && (y[n-1] > .5) !== (y[0] > .5)) edges.unshift(0);
  if(edges.length<5) return empty('too few transitions to infer clock');
  if (options.circular) edges.push(edges[0] + n);
  const lengths = edges.slice(1).map((v,i)=>v-edges[i]);
  const minimum = Math.max(2,options.minChipPx ?? 2);
  const short = lengths.slice().sort((a,b)=>a-b).slice(0,Math.max(3,Math.ceil(lengths.length*.35)));
  const pitch = options.pitch ?? median(short);
  if(pitch<minimum) return empty('chips below spatial resolution');
  const counts=lengths.map(v=>Math.max(1,Math.round(v/pitch)));
  const locals=lengths.map((v,i)=>v/counts[i]);
  const mismatch=median(locals.map(v=>Math.abs(v-pitch)/pitch));
  if(mismatch>.24) return empty('inconsistent chip clock');
  const boundaries=[edges[0]];
  for(let i=0;i<lengths.length;i++) for(let k=1;k<=counts[i];k++) boundaries.push(edges[i]+lengths[i]*k/counts[i]);
  if(options.extendVisible && !options.circular){
    const left=boundaries[1]-boundaries[0],right=boundaries.at(-1)!-boundaries.at(-2)!;
    while(boundaries[0]>0&&boundaries.length<1025)boundaries.unshift(boundaries[0]-left);
    while(boundaries.at(-1)!<n-1&&boundaries.length<1025)boundaries.push(boundaries.at(-1)!+right);
  }
  // Only observable interior is retained. Unlit ends and constant runs cannot
  // establish the extent of an arbitrary payload.
  const pitches=boundaries.slice(1).map((v,i)=>v-boundaries[i]);
  const sigma=Math.max(.35,options.sigma ?? .8);
  if(Math.min(...pitches)<sigma*1.7) return empty('PSF wider than resolvable chips');
  const k=pitches.length;
  if(k>1024) return empty('too many chips');
  // Gaussian-blurred rectangular basis; bounded least squares removes bleed
  // from neighboring lit chips without allowing negative/overshooting light.
  const erf=(x:number)=>{const sign=x<0?-1:1; x=Math.abs(x); const t=1/(1+.3275911*x);return sign*(1-(((((1.061405429*t-1.453152027)*t)+1.421413741)*t-.284496736)*t+.254829592)*t*Math.exp(-x*x));};
  const bases: {indices:number[]; values:number[]; norm:number}[]=[];
  const predicted=new Float64Array(n), amps=new Float64Array(k);
  for(let c=0;c<k;c++) {
    const a=boundaries[c],b=boundaries[c+1],indices:number[]=[],values:number[]=[];
    let norm=0;
    for(let i=options.circular ? Math.floor(a-4*sigma) : Math.max(0,Math.floor(a-4*sigma)); i<(options.circular ? Math.ceil(b+4*sigma) : Math.min(n,Math.ceil(b+4*sigma)));i++) {
      const v=.5*(erf((i-a)/(Math.SQRT2*sigma))-erf((i-b)/(Math.SQRT2*sigma)));
      indices.push(((i%n)+n)%n);values.push(v);norm+=v*v;
    }
    bases.push({indices,values,norm});
  }
  for(let iter=0;iter<16;iter++) for(let c=0;c<k;c++) {
    const b=bases[c];let gradient=0;
    for(let j=0;j<b.indices.length;j++) gradient+=b.values[j]*(y[b.indices[j]]-predicted[b.indices[j]]);
    const next=clamp(amps[c]+gradient/Math.max(.001,b.norm)),delta=next-amps[c];amps[c]=next;
    for(let j=0;j<b.indices.length;j++) predicted[b.indices[j]]+=delta*b.values[j];
  }
  let error=0,samples=0;
  for(let i=options.circular ? 0 : Math.max(0,Math.ceil(boundaries[0]+3*sigma));i<(options.circular ? n : Math.min(n,boundaries[k]-3*sigma));i++){error+=(y[i]-predicted[i])**2;samples++;}
  const quality=clamp(1-Math.sqrt(error/Math.max(1,samples))*3-mismatch);
  const row:ChipGridRow={sampling:{boundaries,sigma,inputRange:options.circular?undefined:[0,n]},clipped:options.clipped,confidences:Array.from(amps),pitches,minChipPx:Math.min(...pitches),quality};
  return {
    status: !options.clipped && options.pitch && quality > .65 ? 'resolved' : 'ambiguous',
    reason: options.pitch ? undefined : 'Clock assumes the shortest repeated runs are single chips. Repeated symbols may hide subdivisions.',
    rows: [row], quality,
  };
}

/** Compile the observed Gaussian cell basis for a fixed lattice and sample mask. */
export function prepareObservedChipCells(
  n: number,
  boundaries: number[],
  sigma: number,
  observed?: ArrayLike<number>,
): ((profile: ArrayLike<number>) => ChipGridRow) | null {
  const k = boundaries.length - 1;
  if (k < 1 || k > 1024 || boundaries.some((v, i) => !Number.isFinite(v) || (i > 0 && v <= boundaries[i - 1]))) return null;
  const pitches = boundaries.slice(1).map((v, i) => v - boundaries[i]);
  const minChipPx = Math.min(...pitches);
  if (minChipPx < sigma * 1.7) return null;

  const erf = (x: number) => {
    const sign = x < 0 ? -1 : 1;
    x = Math.abs(x);
    const t = 1 / (1 + .3275911 * x);
    return sign * (1 - (((((1.061405429*t-1.453152027)*t)+1.421413741)*t-.284496736)*t+.254829592)*t*Math.exp(-x*x));
  };
  const width = Math.SQRT2 * sigma;
  const bases = pitches.map((_, c) => {
    const a = boundaries[c], b = boundaries[c + 1];
    const start = Math.max(0, Math.floor(a - 4 * sigma));
    const end = Math.min(n, Math.ceil(b + 4 * sigma));
    const values = new Float64Array(Math.max(0, end - start));
    let norm = 0;
    for (let i = start; i < end; i++) {
      if (observed && !observed[i]) continue;
      const v = .5 * (erf((i - a) / width) - erf((i - b) / width));
      values[i - start] = v;
      norm += v*v;
    }
    return { start, values, norm: Math.max(.001, norm) };
  });

  // Only overlapping Gaussian supports interact. Precompute their inner
  // products and run the same bounded coordinate updates in cell space.
  const overlaps = bases.map(({ start, values }, c) => {
    const weights: number[] = [];
    let first = c;
    while (first > 0 && bases[first - 1].start + bases[first - 1].values.length > start) first--;
    for (let j = first; j < k && (j === c || bases[j].start < start + values.length); j++) {
      const other = bases[j];
      const end = Math.min(start + values.length, other.start + other.values.length);
      let sum = 0;
      for (let i = Math.max(start, other.start); i < end; i++) sum += values[i - start] * other.values[i - other.start];
      weights.push(sum);
    }
    return { first, weights };
  });
  const prediction = new Float64Array(n), amps = new Float64Array(k), residual = new Float64Array(k);
  return profile => {
    prediction.fill(0);
    amps.fill(0);
    for (let c = 0; c < k; c++) {
      const { start, values } = bases[c];
      let sum = 0;
      for (let j = 0; j < values.length; j++) sum += values[j] * profile[start + j];
      residual[c] = sum;
    }
    for (let pass = 0; pass < 12; pass++) {
      for (let c = 0; c < k; c++) {
        const next = clamp(amps[c] + residual[c] / bases[c].norm);
        const delta = next - amps[c];
        if (delta === 0) continue;
        amps[c] = next;
        const { first, weights } = overlaps[c];
        for (let j = 0; j < weights.length; j++) residual[first + j] -= delta * weights[j];
      }
    }
    for (let c = 0; c < k; c++) {
      if (amps[c] === 0) continue;
      const { start, values } = bases[c];
      for (let j = 0; j < values.length; j++) prediction[start + j] += amps[c] * values[j];
    }
    let error = 0, count = 0;
    for (let i = Math.max(0, Math.ceil(boundaries[0] + 3 * sigma)); i < Math.min(n, boundaries[k] - 3 * sigma); i++) {
      if (observed && !observed[i]) continue;
      error += (profile[i] - prediction[i]) ** 2;
      count++;
    }
    return {
      sampling: { boundaries, sigma, inputRange: [0, n] },
      confidences: Array.from(amps), pitches: [...pitches], minChipPx,
      quality: clamp(1 - 3 * Math.sqrt(error / Math.max(1, count))),
      sourceRange: [boundaries[0], boundaries[k]], clipped: true,
    };
  };
}

/** Fit observed samples on an optically supported shared lattice, including partial cells. */
export function fitObservedChipCells(profile: ArrayLike<number>, boundaries: number[], sigma: number, observed?: ArrayLike<number>): ChipGridRow | null {
  return prepareObservedChipCells(profile.length, boundaries, sigma, observed)?.(profile) ?? null;
}

/** A visible majority is necessary, but cannot replace actual camera samples. */
export function chipCellHasConfidence(visibleFraction:number, observed:ArrayLike<number>, start:number, end:number):boolean {
  if(visibleFraction<=.5)return false;
  for(let i=Math.max(0,Math.ceil(start));i<=Math.min(observed.length-1,Math.floor(end));i++)if(observed[i])return true;
  return false;
}
