// The browser preview provides the same port contract as the viewer worker.
export function openSampleViewer(path, frames) {
  const { port1, port2 } = new MessageChannel();
  const durationNs = 24_000_000_000;
  const channels = frames.map(frame => ({
    name: 'frame/' + frame.role,
    metadata: { messageEncoding: 'x-fovea-raw', width: String(frame.width), height: String(frame.height), encoding: 'rgba8' },
    startNs: 0, lastNs: durationNs, messageCount: 1441,
  }));
  let positionNs = 0;
  let enabled = new Set(channels.map(channel => channel.name));
  let timer;
  const post = (type, data = {}) => port1.postMessage({ type, ...data });
  function publishPosition() {
    post('position', { positionNs, playing: !!timer });
  }
  function publishFrames() {
    for (const frame of frames) {
      const channel = 'frame/' + frame.role;
      if (!enabled.has(channel)) continue;
      post('frame', { channel, buffer: frame.rgba.buffer, byteOffset: 0,
        length: frame.rgba.byteLength, shape: [frame.height, frame.width], channels: 4, convertMs: 0 });
    }
  }
  function pause() {
    clearInterval(timer);
    timer = undefined;
  }
  port1.onmessage = ({ data }) => {
    switch (data?.type) {
      case 'play':
        pause();
        timer = setInterval(() => {
          positionNs = Math.min(durationNs, positionNs + 100_000_000 * data.rate);
          if (positionNs >= durationNs) pause();
          publishPosition();
        }, 100);
        publishPosition();
        break;
      case 'pause':
        pause();
        publishPosition();
        break;
      case 'seek':
        positionNs = Math.max(0, Math.min(durationNs, data.tNs));
        publishPosition();
        publishFrames();
        break;
      case 'set-enabled':
        enabled = new Set(data.channels);
        publishFrames();
        break;
      case 'get-stats':
        post('stats', { requestId: data.requestId, live: Object.fromEntries(data.channels.map(channel =>
          [channel, { decoded: 1, rateHz: 0, lastFrameNs: positionNs }])) });
        break;
      case 'export-start':
        post('error', { message: 'Sample recordings cannot be exported.' });
        break;
      case 'close':
        pause();
        port1.close();
        break;
    }
  };
  window.postMessage('viewer:port', '*', [port2]);
  post('opened', {
    info: { path, channels, durationNs, truncated: false, wideCameraDeclared: true,
      ffmpegAvailable: true, wideCalibrationAvailable: false, baselineMm: 200 },
    sidecar: { status: 'absent' },
  });
  publishFrames();
}
