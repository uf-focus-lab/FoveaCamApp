// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Serves still pictures to the frame surface as if they were rings: the page
// answers for a ring's name, and the worker reads it through this module.
const CHANNEL = 'virtual-rings';

/** Page side. `frameOf(name)` gives `{ rgba, width, height, seq?, periodMs?, originX?, originY?, deviceTimestamp? }`. */
export function serveRings(frameOf) {
  window.foveaRingReader = 'ring-fixture';
  const channel = new BroadcastChannel(CHANNEL);
  channel.onmessage = ({ data: { want } }) => {
    const frame = frameOf(want);
    if (frame) channel.postMessage({ name: want, frame });
  };
}

/** Worker side: the reader addon's calls over the served pictures. */
export function ringReader() {
  const frames = new Map(), channel = new BroadcastChannel(CHANNEL);
  channel.onmessage = ({ data: { name, frame } }) => {
    if (name) frames.set(name, frame);
  };
  const readInto = (name, dest, lastSeq) => {
    const frame = frames.get(name);
    if (!frame) return null;
    const ticks = frame.periodMs ? BigInt(Math.floor(performance.now() / frame.periodMs)) : 0n;
    const seq = BigInt(frame.seq ?? 1) + ticks;
    if (seq <= lastSeq) return null;
    new Uint8Array(dest).set(frame.rgba);
    return { seq, gen: 1, retries: 0, width: frame.width, height: frame.height,
      originX: frame.originX ?? 0, originY: frame.originY ?? 0,
      meta: { deviceTimestamp: BigInt(frame.deviceTimestamp ?? 0) } };
  };
  return {
    open(name) { channel.postMessage({ want: name }); return name; },
    readInto, readSeqInto: readInto,
    close() {},
  };
}
