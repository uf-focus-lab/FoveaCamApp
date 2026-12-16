export function stripDimensions(count: number) {
  const spacing = count > 128 ? 7 : 8;
  return { width: 690, height: count * spacing + 32, spacing };
}

/** Resolvable Gaussian-blurred LED traces with a shared, slightly distorted
 * clock and deterministic binary ground truth. */
export function stripFixture(count: number, shift = 0) {
  const chips = 64, margin = 16;
  const { width, height, spacing } = stripDimensions(count);
  const data = new Uint8Array(width * height);
  const truth: number[][] = [];
  const edges = [margin + shift];
  for (let i = 0; i < chips; i++) edges.push(edges[i] + 10 * (1 + .07 * Math.sin(i * .13)));
  const chipAt = Array.from({ length: width }, (_, x) => edges.findIndex((edge, i) => i > 0 && x < edge) - 1);
  const kernel = Array.from({ length: 9 }, (_, i) => Math.exp(-((i - 4) ** 2) / 2));
  const weight = kernel.reduce((sum, value) => sum + value, 0);
  let state = 0x12345678;
  for (let row = 0; row < count; row++) {
    const bits = Array.from({ length: chips }, (_, i) => {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      return i === 0 || i === chips - 1 ? 1 : (state >>> 0) & 1;
    });
    truth.push(bits);
    const raw = Float64Array.from(chipAt, chip => chip >= 0 ? bits[chip] ?? 0 : 0);
    for (let x = 0; x < width; x++) {
      let intensity = 0;
      for (let i = 0; i < kernel.length; i++) intensity += (raw[x + i - 4] ?? 0) * kernel[i];
      const center = margin + row * spacing + .000004 * (x - width / 2) ** 2;
      for (let y = Math.max(0, Math.floor(center - 4)); y < Math.min(height, Math.ceil(center + 4)); y++)
        data[y * width + x] = Math.max(data[y * width + x],
          Math.round(225 * intensity / weight * Math.exp(-((y - center) ** 2) / 2)));
    }
  }
  return { image: { data, width, height, channels: 1 }, truth };
}
