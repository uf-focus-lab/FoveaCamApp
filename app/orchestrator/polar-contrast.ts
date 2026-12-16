const DIGIT_COUNT = 1 << 16;

function findDigit(counts: Uint32Array, rank: number): [number, number] {
  for (let digit = 0; digit < counts.length; digit++) {
    if (rank < counts[digit]) return [digit, rank];
    rank -= counts[digit];
  }
  throw new RangeError("Polar contrast rank extends past sampled pixels");
}

/** Exact p1/p99 of the polar raster. All polar samples are finite and
 * nonnegative. Their Float32 bit patterns sort in unsigned integer order. */
export function createPolarContrast() {
  const upper = new Uint32Array(DIGIT_COUNT);
  const lowerLo = new Uint32Array(DIGIT_COUNT);
  const lowerHi = new Uint32Array(DIGIT_COUNT);
  const result = new Float32Array(2);
  const ranks = new Uint32Array(result.buffer);
  return (source: Float32Array, count: number): Float32Array => {
    const bits = new Uint32Array(source.buffer, source.byteOffset, count);
    upper.fill(0);
    for (let i = 0; i < count; i++) upper[bits[i] >>> 16]++;
    const [loPrefix, loRank] = findDigit(upper, Math.floor(.01 * (count - 1)));
    const [hiPrefix, hiRank] = findDigit(upper, Math.floor(.99 * (count - 1)));
    lowerLo.fill(0);
    lowerHi.fill(0);
    for (let i = 0; i < count; i++) {
      const key = bits[i];
      const prefix = key >>> 16;
      if (prefix === loPrefix) lowerLo[key & 0xffff]++;
      else if (prefix === hiPrefix) lowerHi[key & 0xffff]++;
    }
    const [lo] = findDigit(lowerLo, loRank);
    const [hi] = findDigit(loPrefix === hiPrefix ? lowerLo : lowerHi, hiRank);
    ranks[0] = (loPrefix << 16) | lo;
    ranks[1] = (hiPrefix << 16) | hi;
    return result;
  };
}
