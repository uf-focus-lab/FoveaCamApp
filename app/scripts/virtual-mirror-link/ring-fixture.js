// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Serves still pictures to the frame surface as if they were rings: the page
// answers for a ring's name, and the worker reads it through this module.
import SurfaceWorker from './surface.worker.js?worker&inline';
import { SURFACE_PORT } from '@lib/surface/protocol';
import { CHANNEL } from './ring-fixture.reader.js';

/** Page side. `frameOf(name)` gives `{ rgba, width, height, seq?, periodMs?, originX?, originY?, deviceTimestamp? }`. */
export function serveRings(frameOf) {
  // The preload's part.
  const worker = new SurfaceWorker();
  worker.postMessage({ reader: 'ring-fixture' });
  window.addEventListener('message', ({ data, ports: [port] }) => {
    if (data === SURFACE_PORT && port) worker.postMessage(null, [port]);
  });
  const channel = new BroadcastChannel(CHANNEL);
  channel.onmessage = ({ data: { want } }) => {
    const frame = frameOf(want);
    if (frame) channel.postMessage({ name: want, frame });
  };
}
