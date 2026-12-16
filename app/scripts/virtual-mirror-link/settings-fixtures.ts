import { connectedTripleHash } from '@lib/calibration-data';
import { getCameraKey } from '@lib/camera-config';
import { makeRecord, recordStore } from '@lib/calibration-records';
import { wireDecode, wireEncode } from '@lib/store-codec';
import { applyOps } from '@lib/store-patch';
import { IDLE_TELECANVAS_STATUS, type TeleCanvasStatus } from '@lib/telecanvas';

const cameras = ['L', 'C', 'R'].map((role, index) => ({ vendor: 'FLIR', model: 'Blackfly S', serial: String(24061501 + index), role }));
const docs = new Map<string, string>();
let installed: Promise<void> | undefined;

export function installSettingsFixture(bridge: typeof window.foveaBridge) {
  return installed ??= configure(bridge);
}

async function configure(bridge: typeof window.foveaBridge) {
  const tripleHash = await connectedTripleHash(cameras);
  if (tripleHash) {
    docs.set('triples/' + tripleHash, wireEncode({ nickname: 'Sample rig', baseline_mm: 150, settle_time_us: 400, delay_compensation_ms: 1.1 }));
    const record = await makeRecord({ kind: 'intrinsic', calibration: { sensor_size: [640, 480], rms: .216 } }, {
      created: '2026-11-22T00:00:00.000Z', label: 'Sample intrinsic',
      associations: [{ cameraKey: getCameraKey(cameras[1]), role: 'C', tripleHash }],
    });
    docs.set(recordStore(record.inner.kind) + '/' + record.id, wireEncode(record));
  }
  const listeners = new Set<(key: string[], wire: string) => void>();
  const teleListeners = new Set<(status: TeleCanvasStatus) => void>();
  let tele = { ...IDLE_TELECANVAS_STATUS };
  let savedJson: string | undefined;
  const pathKey = (path: string[]) => path.join('/');
  const read = async (path: string[], fallback: string) => {
    const key = pathKey(path);
    if (!docs.has(key)) docs.set(key, fallback);
    return docs.get(key)!;
  };
  const clear = async (path: string[]) => { docs.delete(pathKey(path)); };

  Object.assign(bridge, {
    readStore: read,
    readStoreOnce: read,
    clearStore: clear,
    trashStoreDoc: clear,
    listStore: async (path: string[]) => {
      const prefix = path.length ? pathKey(path) + '/' : '';
      return [...new Set([...docs.keys()].filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length).split('/')[0]))];
    },
    patchStore: async (path: string[], ops: string) => {
      const key = pathKey(path);
      const next = wireEncode(applyOps(wireDecode(docs.get(key) ?? '{}'), wireDecode(ops)));
      docs.set(key, next);
      for (const listener of listeners) listener(path, next);
    },
    onStoreChanged: (callback: (key: string[], wire: string) => void) => {
      listeners.add(callback);
      return () => listeners.delete(callback);
    },
    onProbeCameras: (callback: (values: typeof cameras) => void) => {
      queueMicrotask(() => callback(cameras));
      return () => {};
    },
    validateWritablePath: async (path: string) => !path.startsWith('/nonexistent'),
    getTeleCanvasStatus: async () => tele,
    applyTeleCanvas: async (mode: TeleCanvasStatus['mode'], port: number) => {
      tele = mode === 'host' ? { mode, listening: true, port, urls: [`http://localhost:${port}/`], error: null } : { ...IDLE_TELECANVAS_STATUS };
      for (const listener of teleListeners) listener(tele);
    },
    onTeleCanvasStatus: (listener: (status: TeleCanvasStatus) => void) => {
      teleListeners.add(listener);
      return () => teleListeners.delete(listener);
    },
    showJsonSaveDialog: async () => 'sample-calibration.json',
    showJsonOpenDialog: async () => savedJson ? 'sample-calibration.json' : null,
    writeTextFile: async (_path: string, text: string) => { savedJson = text; },
    readTextFile: async () => savedJson ?? '',
  });
}
