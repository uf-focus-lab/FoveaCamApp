import { createSaveRun } from "@lib/save-run";
import { applyOps } from '@lib/store-patch';
import { APP_CONFIG_PATH } from '@lib/config-schema';
import { IDLE_TELECANVAS_STATUS, IDLE_TELECANVAS_TARGET, teleCanvasTargetOf } from '@lib/telecanvas';
import { wireDecode, wireEncode } from '@lib/store-codec';
import { Channel, topic } from '@lib/orchestrator/protocol';
import { controller, system } from '@lib/orchestrator/contracts';
import { nodeId } from '@lib/orchestrator/graph-contract';
import { parsePane } from '@lib/projection/descriptor';
import { appById } from '@lib/windows';
import { openSampleViewer } from './viewer-fixture';
import { sessionChannel } from './session-channel';
import { plannedGrid } from '@modules/calibrate-extrinsic/sequence-view';

const query = new URLSearchParams(location.search);
const generation = query.get('demoGeneration');
const windowType = query.get('window');
const utilityApp = { capture: 'manual-control', debug: 'disparity-scope', projection: 'manual-control' };
const selectedPane = windowType === 'projection' ? parsePane(query.get('pane')) : null;
const appId = query.get('app') || query.get('fixtureApp') || utilityApp[windowType];
const metadata = appId && appById(appId);
let connected = !query.has('missing') && windowType !== 'welcome';

function send(kind, fields = {}) {
  if (generation && parent !== window) {
    parent.postMessage({ kind: 'fovea-demo:' + kind, generation, ...fields }, location.origin);
  }
}

const openScene = (scene, toggle = false) => send('open-scene', { scene, toggle });
if (generation) window.close = () => send('close-scene');
const cameras = ['L', 'C', 'R'].map((role, i) => ({
  role, serial: String(24061501 + i), vendor: 'FLIR', model: 'Blackfly S',
}));
const serials = Object.fromEntries(cameras.map(camera => [camera.role, camera.serial]));
const watchers = new Set();
addEventListener('message', ({ source, origin, data }) => {
  if (source !== parent || origin !== location.origin || data?.generation !== generation
      || data.kind !== 'fovea-demo:camera-state') return;
  connected = data.connected === true;
  for (const watcher of watchers) watcher(connected ? cameras : []);
});

const contracts = {
  'disparity-scope': () => import('@modules/disparity-scope/contract').then(module => module.disparity),
  'multi-fovea': () => import('@modules/multi-fovea/contract').then(module => module.multiFovea),
  'split-tracking': () => import('@modules/split-tracking/contract').then(module => module.splitTracking),
  'manual-control': () => import('@modules/manual-control/contract').then(module => module.manualControl),
  'single-capture': () => import('@modules/single-capture/contract').then(module => module.liveview),
  'manage-cameras': () => import('@modules/manage-cameras/contract').then(module => module.manageCameras),
  'calibrate-intrinsic': () => import('@modules/calibrate-intrinsic/contract').then(module => module.calibrateIntrinsic),
  'calibrate-extrinsic': () => import('@modules/calibrate-extrinsic/contract').then(module => module.calibrateExtrinsic),
  'calibrate-distortion': () => import('@modules/calibrate-distortion/contract').then(module => module.calibrateDistortion),
  'calibrate-drift': () => import('@modules/calibrate-drift/contract').then(module => module.calibrateDrift),
};
const contract = contracts[appId] ? await contracts[appId]() : undefined;
const state = structuredClone(contract?.state ?? {});
if (connected && Object.hasOwn(state, 'serials')) state.serials = serials;
const telemetry = structuredClone(contract?.telemetry ?? {});
if ('ready' in telemetry) telemetry.ready = connected;
if ('cameras' in telemetry) telemetry.cameras = connected ? cameras : [];
if ('list' in telemetry) telemetry.list = connected ? cameras : [];

function plainCard() {
  const card = new OffscreenCanvas(640, 480), context = card.getContext('2d');
  context.fillStyle = '#3a3d40';
  context.fillRect(0, 0, 640, 480);
  context.fillStyle = '#c8cacc';
  context.fillRect(250, 180, 140, 120);
  return card.transferToImageBitmap();
}

async function sample(role, name) {
  const response = await fetch('/__internal-assets/ui-redesign/scene-' + name + '.webp');
  // The demo images are not part of this folder; without them the streams show a plain card.
  const bitmap = response.headers.get('content-type')?.startsWith('image/')
    ? await createImageBitmap(await response.blob()) : plainCard();
  const { width, height } = bitmap;
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext('2d');
  context.drawImage(bitmap, 0, 0);
  bitmap.close();
  const source = context.getImageData(0, 0, width, height);
  return {
    role, rgba: source.data, width, height, channels: 4, stride: width * 4,
    bytesPerFrame: source.data.byteLength, ringDepth: 3, dtype: 'U8', pixelFormat: 'RGBA8',
  };
}
const frames = connected && (contract || windowType === 'viewer' || windowType === 'projection')
  ? await Promise.all([sample('L', 'left'), sample('C', 'wide'), sample('R', 'right')])
  : [];
const frameByRole = Object.fromEntries(frames.map(frame => [frame.role, frame]));
const pipes = new Map();
function registerPipe(id, frame) {
  if (id && frame) pipes.set(id, frame);
}
function pipeSpec(id, frame) {
  const { width, height, channels, stride, bytesPerFrame, ringDepth, dtype, pixelFormat } = frame;
  return { id, width, height, channels, stride, bytesPerFrame, ringDepth, dtype, pixelFormat };
}
for (const frame of frames) {
  const serial = serials[frame.role];
  registerPipe(nodeId.convert(serial), frame);
  registerPipe(nodeId.undistort(serial), frame);
}
const wide = frameByRole.C;
const centerPreviews = wide && ['disparity-scope', 'manual-control'].includes(appId)
  ? Object.fromEntries(await Promise.all(['sliced','disparity','anaglyph','sgbm'].map(async name =>
    [name, await sample('C', name)])))
  : {};
if (wide && appId === 'disparity-scope') {
  registerPipe(nodeId.slice(serials.C, 'scope-tile'), centerPreviews.sliced);
  registerPipe(nodeId.slice(serials.C, 'scope-strip'), centerPreviews.sliced);
  registerPipe(nodeId.stereo('composite'), centerPreviews.disparity);
  registerPipe(nodeId.heatmap(nodeId.stereo('scope'), 'view'), centerPreviews.sgbm);
  telemetry.status = 'Tracking';
}
if (wide && appId === 'manual-control') {
  registerPipe(nodeId.stereo('manual-composite'), centerPreviews.disparity);
  registerPipe(nodeId.heatmap(nodeId.stereo('manual'), 'view'), centerPreviews.sgbm);
}
if (selectedPane?.source.kind === 'pipe' && !pipes.has(selectedPane.source.id)) {
  const role = query.get('fixtureRole')
    || cameras.find(camera => selectedPane.source.id.includes(camera.serial))?.role
    || 'C';
  registerPipe(selectedPane.source.id, frameByRole[role]);
}
const point = (x, y) => ({ x, y });
const zero = () => point(0, 0);
const samplePoints = (wide && [0, 1, 2, 3].map(i =>
  point(wide.width * (0.43 + 0.14 * (i % 2)), wide.height * (0.43 + 0.14 * Math.floor(i / 2))))) || [];
if (appId === 'multi-fovea') {
  const phase = query.get('rollingPhase') ?? 'idle';
  const error = query.get('rollingError');
  Object.assign(telemetry.rolling, { available: connected && phase !== 'unavailable', phase: phase === 'unavailable' ? 'idle' : phase, error });
  telemetry.streamFaults = Object.fromEntries([...(query.get('fault') ?? '')].map(role => [role, '[Aravis] sample device error']));
  telemetry.wideControls = { fps: { min: 1, max: 120, value: 60 }, gainDb: { min: 0, max: 24, value: 3 }, exposureUs: { min: 50, max: 10000, value: 4400 } };
}
if (wide && telemetry.detection?.L !== undefined) {
  telemetry.detection = Object.fromEntries(['L', 'C', 'R'].map(role => [role, { points: samplePoints }]));
}
if (wide && appId === 'calibrate-extrinsic') {
  telemetry.detectionFresh = { L: true, C: true, R: true };
  telemetry.mirror = { left: point(23, -17), right: point(-27, 11) };
}
/** `?app=calibrate-extrinsic&sequence=absent|ambiguous|idle|limits|running|done`: a grid a platform page asked for;
 *  `&refuse`: every capture fails. */
const sequence = appId === 'calibrate-extrinsic' ? query.get('sequence') : null;
const sequenceGrid = { cols: 5, rows: 5 };
const sequenceFaults = { 5: ['no_marker', 'No marker on R.'], 9: ['servo_at_limit', 'L cannot turn far enough to centre the marker.'] };
const sequenceBox = { pan: [-8, 10], tilt: [-5, 6] };
const sequenceLog = sequence === 'running' || sequence === 'done' ? [{
  seq: 1, t: Date.now(), who: 'tristepper', command: 'calibrate-extrinsic.runZigzag', args: sequenceGrid, status: 'running',
}] : [];
async function playSequence(publish, record) {
  const set = patch => { telemetry.sequence = { ...telemetry.sequence, ...patch }; publish(); };
  if (sequence === 'limits') set({ phase: 'limits', index: 12 });
  if (!sequenceLog.length) return;
  const { points } = plannedGrid(sequenceBox, sequenceGrid.cols, sequenceGrid.rows), total = points.length;
  const grid = () => ({ ...sequenceGrid, points: [...points] });
  set({ phase: 'zigzag', box: sequenceBox, index: 1, grid: grid() });
  for (let index = 1; index <= (sequence === 'done' ? total : 13); index++) {
    set({ index });
    await new Promise(resolve => setTimeout(resolve, 20));
    if (sequence === 'running' && index === 13) return;
    const [code, message] = sequenceFaults[index] ?? [];
    points[index - 1] = { ...points[index - 1], state: code ? 'skipped' : 'sampled', ...(code && { fault: { code, message } }) };
    set({ grid: grid(), ...(code && { lastFault: { code, message } }) });
    if (!code) record();
  }
  set({ phase: 'idle' });
}
if (wide && appId === 'calibrate-distortion') {
  const projection = { H: [1, 0, 12, 0, 1, -8, 0, 0, 1], points: samplePoints };
  telemetry.projection = { L: projection, R: projection };
}
if (wide && appId === 'calibrate-drift') {
  telemetry.derived = { L: point(0.025, -0.01), R: point(-0.03, 0.016) };
  telemetry.saved = { L: zero(), R: zero() };
}
if (wide && 'size' in telemetry) {
  const size = { width: wide.width, height: wide.height };
  telemetry.size = telemetry.size?.L ? { L: size, C: size, R: size } : size;
  for (const key of ['target', 'L_PX', 'R_PX']) {
    if (key in telemetry && telemetry[key]?.x !== undefined) telemetry[key] = { x: size.width / 2, y: size.height / 2 };
  }
}
if (appId === 'calibrate-intrinsic' && connected) {
  telemetry.views = Object.fromEntries(cameras.map(info => [info.serial, {
    info, role: info.role, calibrated_at: null, fov: null, rms: null,
  }]));
}
if (appId === 'manage-cameras' && connected) {
  telemetry.pair = {
    left: serials.L, right: serials.R, divergent: [],
    budget: { pulseUs: 4400, maxRateHz: 120, minIntervalMs: 8.33, exposureUsL: 4400, exposureUsR: 4400 },
  };
  const range = (min, max) => ({ min, max });
  telemetry.views = Object.fromEntries(cameras.map(info => [info.serial, {
    description: info.vendor + ' ' + info.model, role: info.role,
    pixel_format: 'Mono8', pixel_format_options: ['Mono8', 'Mono12'],
    frame_rate_available: true, frame_rate_enable: true, frame_rate: 60, frame_rate_range: range(1, 120),
    exposure_auto_available: true, exposure_auto: 'Off', exposure: 4400, exposure_range: range(50, 10000),
    gain_auto_available: true, gain_auto: 'Off', gain: 3, gain_range: range(0, 24),
    black_level_available: true, black_level_auto_available: true, black_level_auto: 'Off',
    black_level: 1.2, black_level_range: range(0, 10),
  }]));
}
const captureNames = { left: 'L', center: 'C', right: 'R' };
const captured = () => Object.fromEntries(Object.entries(captureNames)
  .filter(([, role]) => frameByRole[role]).map(([name, role]) => {
    const frame = frameByRole[role];
    return [name, { shape: [frame.height, frame.width], channels: frame.channels, exposure: 4400 }];
  }));
if (windowType === 'capture') telemetry.capture_meta = captured();
function payload(frame) {
  return frame ? { shape: [frame.height, frame.width], channels: frame.channels, data: frame.rgba.buffer.slice(0) } : null;
}

const store = new Map();
async function readStore(path, fallback = null) {
  const key = path.join('/');
  if (!store.has(key)) store.set(key, windowType === 'welcome' && path[0] === 'triples'
    ? wireEncode({ nickname: 'FoveaCam Duo Mini' }) : fallback);
  return store.get(key);
}
const dispose = () => {};
const listen = () => dispose;
const controllerTelemetry = {
  ...controller.telemetry, connected, enabled: connected, differentialVolts: 200,
};
const mirrorVolts = { left: { x: 23, y: -17 }, right: { x: -27, y: 11 } };

addEventListener('message', ({ data, ports }) => {
  if (data?.kind !== 'fovea:shm:init') return;
  const port = ports[0];
  port.onmessage = ({ data: request }) => {
    if (request.kind !== 'fovea:pipe:read') return;
    const { id, buffer, lastSeq, shmName } = request;
    const frame = pipes.get(shmName);
    const fresh = frame && lastSeq < 1n;
    if (fresh) new Uint8Array(buffer).set(frame.rgba);
    port.postMessage({ kind: 'fovea:pipe:read-done', id, buffer,
      ...(fresh ? { seq: 1n, width: frame.width, height: frame.height, originX: 0, originY: 0 } : {}) }, [buffer]);
  };
});

const profiler = windowType === 'profiler'
  ? await import.meta.glob('./profiler-fixtures.js')['./profiler-fixtures.js']?.()
  : undefined;
function connectOrchestrator() {
  const { port1, port2 } = new MessageChannel();
  const ch = new Channel({ post: (data, transfer) => port1.postMessage(data, transfer ?? []),
    onMessage: fn => { port1.onmessage = event => fn(event.data); }, close: () => port1.close() });
  const name = metadata?.session;
  let onStateChange = () => {};
  const fixture = name && contract
    && sessionChannel(ch, name, { state, contract, onWrite: (key, value) => onStateChange(key, value) });
  function publish(session, state, telemetry) {
    for (const [key, value] of Object.entries(state)) ch.emit(topic.state(session), { key, value });
    if (session === name && fixture) fixture.telemetry(telemetry);
    else ch.emit(topic.telemetry(session), telemetry);
  }
  function publishFrames(session) {
    if (!wide || !contract) return;
    for (const frame of contract.frames) {
      const image = {
        proj_L: frameByRole.L, proj_R: frameByRole.R,
        match_left: centerPreviews.disparity, match_right: centerPreviews.sgbm,
      }[frame] ?? centerPreviews.sliced ?? wide;
      ch.sendFrame(topic.frame(session, frame), payload(image));
    }
    if (appId === 'manage-cameras') for (const [role, serial] of Object.entries(serials)) {
      ch.sendFrame(topic.frame(session, serial), payload(frameByRole[role]));
    }
  }
  ch.onFrameInterest(frameTopic => {
    const source = selectedPane?.source;
    if (source?.kind !== 'frame' || frameTopic !== topic.frame(source.session, source.frame) || !wide) return;
    const role = cameras.find(camera => camera.serial === source.frame)?.role;
    const image = (role && frameByRole[role]) ?? {
      proj_L: frameByRole.L, proj_R: frameByRole.R,
      match_left: centerPreviews.disparity, match_right: centerPreviews.sgbm,
    }[source.frame] ?? centerPreviews.sliced ?? wide;
    ch.sendFrame(frameTopic, payload(image));
  });
  ch.on(topic.subscribe, (request) => {
    const session = typeof request === 'string' ? request : request.name;
    if (session === name) {
      publish(name, state, telemetry);
      publishFrames(name);
      setTimeout(() => publishFrames(name), 200);
    }
    if (session === 'controller') publish(session, controller.state, controllerTelemetry);
    if (session === 'system') publish(session, system.state, { ...system.telemetry, cameraCount: connected ? cameras.length : 0 });
    if (session === 'pipes') ch.emit(topic.state(session), { key: 'pipes',
      value: Object.fromEntries([...pipes].map(([id, frame]) => [id, { epoch: 1, spec: pipeSpec(id, frame) }])) });
  });
  if (name && contract) {
    const { setState } = fixture;
    onStateChange = (key, value) => {
      if (key === 'view' && centerPreviews.anaglyph) {
        const composite = nodeId.stereo(appId === 'manual-control' ? 'manual-composite' : 'composite');
        registerPipe(composite, value === 'anaglyph' ? centerPreviews.anaglyph : centerPreviews.disparity);
        ch.emit(topic.state('pipes'), { key: 'pipes', value: Object.fromEntries([...pipes].map(([id, frame]) =>
          [id, { epoch: value === 'anaglyph' && id === composite ? 2 : 1, spec: pipeSpec(id, frame) }])) });
      }
    };
    const updateTelemetry = () => fixture.telemetry(telemetry);
    const setRolling = (phase, targets = telemetry.rolling.targets) => {
      const { revisions } = telemetry.rolling;
      telemetry.rolling = { ...telemetry.rolling, phase, targets,
        revisions: Object.fromEntries(targets.map(({ id }) => [id, (revisions[id] ?? 0) + 1])) };
      updateTelemetry();
      return { ok: true };
    };
    const updateCapture = next => { telemetry.capture_meta = next; updateTelemetry(); };
    const setCamera = (serial, key, value) => {
      if (!telemetry.views[serial]) return;
      telemetry.views[serial][key] = value;
      updateTelemetry();
    };
    const setPair = (key, value) => {
      setCamera(serials.L, key, value);
      setCamera(serials.R, key, value);
    };
    const setDrift = (role, useDerived) => {
      for (const eye of role === 'ALL' ? ['L', 'R'] : [role]) telemetry.saved[eye] = useDerived ? telemetry.derived[eye] : null;
      updateTelemetry();
    };
    const recordExtrinsic = () => {
      const record = { img_pts: samplePoints, obj_pts: samplePoints.map((_, index) => ({ x: index % 2, y: Math.floor(index / 2), z: 0 })) };
      const offset = telemetry.records.length * 3;
      telemetry.records.push({
        L: { ...record, voltage: point(23 + offset, -17) }, C: { ...record, angle: point(offset / 100, 0) },
        R: { ...record, voltage: point(-27 - offset, 11) },
      });
      updateTelemetry();
    };
    if (sequence) setTimeout(() => void playSequence(updateTelemetry, recordExtrinsic), 300);
    const setMirrorOverride = (key, eye, { value, release }) => {
      setState(key, { engaged: !release, value: release ? null : value });
      if (release) return;
      mirrorVolts[eye] = value;
      if (telemetry.mirror) {
        telemetry.mirror[eye] = value;
        updateTelemetry();
      }
    };
    const findLimits = async () => {
      telemetry.sequence = { ...telemetry.sequence, phase: 'limits', index: 0, grid: null, lastFault: null, box: null };
      for (let index = 1; index <= 8; index++) {
        telemetry.sequence = { ...telemetry.sequence, index };
        updateTelemetry();
        await new Promise(resolve => setTimeout(resolve, 200));
      }
      telemetry.sequence = { ...telemetry.sequence, phase: 'idle', box: sequenceBox };
      updateTelemetry();
      return sequenceBox;
    };
    const actions = {
      findLimits,
      refresh: () => connected ? cameras : [],
      select: ({ serial }) => {
        setState('activeSerial', serial);
        telemetry.detection = { points: samplePoints };
        telemetry.detectRate = 30;
        updateTelemetry();
      },
      deselect: () => setState('activeSerial', null),
      capture: () => {
        if (appId === 'calibrate-extrinsic') {
          if (query.has('refuse')) throw Object.assign(new Error('The marker is not centred on L.'), { code: 'not_settled' });
          return recordExtrinsic();
        }
        if (appId !== 'calibrate-intrinsic') return updateCapture(captured());
        const width = 80;
        const height = 45;
        const data = new Uint8Array(width * height);
        for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
          data[y * width + x] = wide.rgba[(Math.floor(y * wide.height / height) * wide.width + Math.floor(x * wide.width / width)) * 4];
        }
        telemetry.records.push({ id: Date.now(), width, height, data });
        telemetry.recordCount = telemetry.sampleCount = telemetry.records.length;
        updateTelemetry();
      },
      removeRecord: ({ id, index }) => {
        if (appId === 'calibrate-extrinsic') telemetry.records.splice(index, 1);
        else {
          telemetry.records = telemetry.records.filter(record => record.id !== id);
          telemetry.recordCount = telemetry.sampleCount = telemetry.records.length;
        }
        updateTelemetry();
      },
      calibrateNow: () => {
        telemetry.lastRms = 0.27;
        if (state.activeSerial) Object.assign(telemetry.views[state.activeSerial], { rms: telemetry.lastRms, fov: { x: 1.14, y: 0.72 }, calibrated_at: new Date().toISOString() });
        updateTelemetry();
      },
      clearRecords: () => { telemetry.records = []; updateTelemetry(); },
      confirm: () => { telemetry.saved = true; updateTelemetry(); },
      finalize: () => {
        const samples = telemetry.records.length;
        telemetry.finalized = samples >= 3;
        telemetry.fin = { samples, minSamples: 3, residuals: telemetry.records.map(() => ({ L: 0.28, R: 0.31 })), rmsL: 0.28, rmsR: 0.31 };
        setState('step', 'FIN');
        updateTelemetry();
      },
      setStep: ({ step }) => setState('step', step),
      setPreviewTarget: ({ p }) => { telemetry.preview.cursor_l = p; telemetry.preview.cursor_r = p; updateTelemetry(); },
      pidOverrideL: command => setMirrorOverride('pidOverrideL', 'left', command),
      pidOverrideR: command => setMirrorOverride('pidOverrideR', 'right', command),
      updateDrift: ({ role }) => setDrift(role, true),
      clearDrift: ({ role }) => setDrift(role, false),
      set: ({ serial, key, value }) => setCamera(serial, key, value),
      setPixelFormat: ({ serial, format }) => setCamera(serial, 'pixel_format', format),
      setPair: ({ key, value }) => setPair(key, value),
      setPairPixelFormat: ({ format }) => setPair('pixel_format', format),
      testTrigger: () => {
        const verdict = { sw: 'ok', hw: 'ok' };
        telemetry.trigger_test = { at: Date.now(), L: verdict, C: verdict, R: verdict };
        updateTelemetry();
      },
      setTrackerType: ({ type }) => setState('tracker_type', type),
      setTile: tile => setState('tile', tile),
      setGains: gains => setState('gains', gains),
      steerEye: ({ eye, volt }) => { telemetry.volt[eye] = volt; updateTelemetry(); },
      splitEye: ({ side, volt }) => { telemetry.volt[side.toUpperCase()] = volt; updateTelemetry(); },
      steer: ({ mode, value }) => { telemetry[mode === 'pixel' ? 'target' : 'target_angle'] = value; updateTelemetry(); },
      armCenter: ({ eye }) => { telemetry.tracking[eye] = true; updateTelemetry(); },
      setTargetEnabled: ({ index, enabled }) => {
        setState('targets', state.targets.map((target, i) => index === i ? { ...target, enabled } : target));
        Object.assign(telemetry.targets[index], { enabled, active: enabled, streamHz: enabled ? 30 : 0 });
        updateTelemetry();
      },
      startRolling: ({ targets }) => setRolling('running', targets),
      updateRolling: ({ targets }) => setRolling('running', targets),
      stopRolling: () => setRolling('idle'),
      previewVolts: queries => queries.map(() => ({ l: mirrorVolts.left, r: mirrorVolts.right })),
      captureShot: () => updateCapture(captured()),
      getCapturePreview: ({ resource }) => payload(frameByRole[captureNames[resource]]),
      saveCapture: () => updateCapture({}),
      discardCapture: () => updateCapture({}),
    };
    for (const command of Object.keys(contract.commands)) ch.handle(topic.command(name, command), actions[command] ?? dispose);
  }
  ch.handle(topic.command('controller', 'connect'), () => connected);
  ch.handle(topic.command('pipes', 'connectPipe'), ({ pipeId }) => {
    const frame = pipes.get(pipeId);
    if (!frame) throw new Error('No sample stream for ' + pipeId);
    return { pipeId, shmName: pipeId, spec: pipeSpec(pipeId, frame), ringDepth: 3, epoch: 1 };
  });
  ch.handle(topic.command('pipes', 'disconnectPipe'), dispose);
  ch.handle(topic.command('system', 'listCameras'), () => connected ? cameras : []);
  profiler?.installProfilerFixtures?.(ch);
  window.postMessage('orchestrator:port', '*', [port2]);
}

let teleCanvasStatus = IDLE_TELECANVAS_STATUS;
let teleCanvasTarget = IDLE_TELECANVAS_TARGET;
const teleCanvasStatusListeners = new Set();
const teleCanvasTargetListeners = new Set();

function updateTeleCanvasFromDoc(path, wire) {
  if (path.length !== APP_CONFIG_PATH.length || !path.every((key, i) => key === APP_CONFIG_PATH[i])) return;
  const next = teleCanvasTargetOf(wire === undefined ? undefined : wireDecode(wire));
  const previous = teleCanvasTarget;
  teleCanvasTarget = next;

  if (next.mode !== previous.mode || (next.mode === 'host' && next.port !== previous.port)) {
    teleCanvasStatus = next.mode === 'host'
      ? { mode: 'host', listening: true, port: next.port, urls: [`http://localhost:${next.port}/`], error: null }
      : IDLE_TELECANVAS_STATUS;
    teleCanvasStatusListeners.forEach(listener => listener(teleCanvasStatus));
  }
  if (next.mode !== previous.mode || next.port !== previous.port || next.url !== previous.url) {
    teleCanvasTargetListeners.forEach(listener => listener(next));
  }
}
const { installConnectorFixture } = await import('./connector-fixture');
window.foveaBridge = new Proxy({
  onProbeCameras: watcher => {
    watchers.add(watcher);
    queueMicrotask(() => watcher(connected ? cameras : []));
    return () => watchers.delete(watcher);
  },
  connectOrchestrator,
  readStore, readStoreOnce: readStore,
  onStoreChanged: listen,
  onOrchestratorDown: listen,
  onWindowState: listen,
  patchStore: async (path, encodedOps) => {
    const key = path.join('/');
    const next = wireEncode(applyOps(wireDecode(store.get(key)), wireDecode(encodedOps)));
    store.set(key, next);
    updateTeleCanvasFromDoc(path, next);
  },
  openAppWindow: openScene,
  openConfigWindow: () => openScene('config'),
  openProfilerWindow: () => openScene('profiler'),
  openTeleCanvasWindow: () => openScene('telecanvas'),
  openConnectorWindow: () => openScene('connector'),
  openDebugWindow: (_session, kind) => openScene(kind === 'capture' ? 'capture' : 'debug'),
  toggleDebugWindow: (_session, kind) => openScene(kind === 'capture' ? 'capture' : 'debug', true),
  openProjectionWindow: pane => send('open-scene', { scene: 'projection', pane, fixtureApp: appId }),
  getTeleCanvasTarget: async () => teleCanvasTarget,
  onTeleCanvasTarget: listener => {
    teleCanvasTargetListeners.add(listener);
    return () => teleCanvasTargetListeners.delete(listener);
  },
  getTeleCanvasStatus: async () => teleCanvasStatus,
  onTeleCanvasStatus: listener => {
    teleCanvasStatusListeners.add(listener);
    return () => teleCanvasStatusListeners.delete(listener);
  },
  validateWritablePath: async path => Boolean(path),
  pathExists: async () => false,
  ...createSaveRun(appId, () => '~/Downloads'),
  resolvePath: async (...parts) => parts.join('/'),
  ...profiler?.profilerBridge,
}, { get: (target, key) => target[key] ?? (String(key).startsWith('on') ? listen : dispose) });
installConnectorFixture(window.foveaBridge, windowType === 'connector' ? 'three'
  : sequence ? { absent: 'idle', ambiguous: 'platforms' }[sequence] ?? 'platform' : null, sequence ? sequenceLog : undefined);

const { bootWindow } = await import('@src/windows/boot');
if (windowType === 'welcome') {
  const { default: WelcomeWindow } = await import('@src/windows/WelcomeWindow.vue');
  bootWindow(WelcomeWindow, {}, { demoChrome: 'content' });
  send('camera-ready');
} else if (windowType === 'profiler') {
  const { default: ProfilerWindow } = await import('@src/profiler/ProfilerWindow.vue');
  bootWindow(ProfilerWindow, {}, { demoChrome: 'toolbar' });
} else if (windowType === 'telecanvas') {
  const { default: TeleCanvasWindow } = await import('@src/windows/TeleCanvasWindow.vue');
  bootWindow(TeleCanvasWindow, {}, { demoChrome: 'content' });
} else if (windowType === 'connector') {
  const { default: ConnectorWindow } = await import('@src/windows/ConnectorWindow.vue');
  bootWindow(ConnectorWindow, {}, generation ? { demoChrome: 'content' } : undefined);
} else if (windowType === 'viewer') {
  const { default: ViewerWindow } = await import('@src/windows/ViewerWindow.vue');
  bootWindow(ViewerWindow, { path: 'Sample recording.fcap' }, { demoChrome: 'toolbar' });
} else if (windowType === 'projection') {
  const { default: ProjectionWindow } = await import('@src/windows/ProjectionWindow.vue');
  bootWindow(ProjectionWindow, { session: 'manual-control', frame: 'center', layout: '', pane: query.get('pane') ?? '' }, { demoChrome: 'content' });
} else if (windowType === 'capture' || windowType === 'debug') {
  const { default: DebugWindow } = await import('@src/windows/DebugWindow.vue');
  bootWindow(DebugWindow, { session: metadata.session, kind: windowType === 'capture' ? 'capture' : 'debugger' }, { demoChrome: 'content' });
} else if (windowType === 'config') {
  const install = import.meta.glob('./settings-fixtures.ts')['./settings-fixtures.ts'];
  if (install) await (await install()).installSettingsFixture(window.foveaBridge, updateTeleCanvasFromDoc);
  const { default: ConfigWindow } = await import('@src/windows/ConfigWindow.vue');
  bootWindow(ConfigWindow, {}, { demoChrome: 'content' });
} else if (windowType === 'frames') {
  const load = import.meta.glob('./FrameSamples.vue')['./FrameSamples.vue'];
  if (!load) throw new Error('Frame specimens are unavailable');
  const { default: FrameSamples } = await load();
  bootWindow(FrameSamples, {}, { demoChrome: 'content' });
} else if (windowType === 'ui-kit') {
  const load = import.meta.glob('./UiKitSamples.vue')['./UiKitSamples.vue'];
  if (!load) throw new Error('UI kit specimens are unavailable');
  const { default: UiKitSamples } = await load();
  bootWindow(UiKitSamples, {}, { demoChrome: 'content' });
} else if (metadata && (contract || appId === 'playground')) {
  const { default: AppWindow } = await import('@src/windows/AppWindow.vue');
  bootWindow(AppWindow, { appId }, { demoChrome: 'toolbar' });
} else {
  throw new Error('Unknown original UI fixture');
}
