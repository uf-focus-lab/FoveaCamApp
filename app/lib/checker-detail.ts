// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// Licensed under the MIT license.

export type CheckerImage = {
  data: Uint8Array;
  width: number;
  height: number;
  channels: number;
};

export function intensityAt(image: CheckerImage, index: number): number {
  const { data, channels } = image;
  if (channels === 1) return data[index];
  const p = index * channels;
  const a = data[p], b = data[p + 1], c = data[p + 2];
  return a > b ? (a > c ? a : c) : (b > c ? b : c);
}
