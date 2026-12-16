export const rows = 23, columns = 31;

export function linearPayloadFixture(seed: number, shift = 0) {
  const width = 1440, height = 1080;
  const data = new Uint8Array(width * height);
  let state = seed;
  const bits = Array.from({ length: rows }, (_, r) => Array.from({ length: columns }, (_, c) => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    const on = c === 0 || c === columns - 1 || Boolean(state & 1);
    if (on) {
      const center = 79 + r * 41, start = 118 + c * 38 + shift;
      for (let dy = -3; dy <= 3; dy++) {
        const first = (center + dy) * width + start;
        data.fill(Math.round(230 * Math.exp(-dy*dy / 3)), first, first + 38);
      }
    }
    return on;
  }));
  return { image: { width, height, channels: 1, data }, bits };
}
