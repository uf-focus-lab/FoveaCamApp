// Browser-only fixture for interactive previews and passive screenshots. Real decoder outputs are loaded
// from replay; the Channel responders represent just enough app state to draw.
// They never connect a camera, a controller, or a remote projection.
import { createSaveRun } from "@lib/save-run";
import { applyOps } from "@lib/store-patch";
import { wireDecode, wireEncode } from "@lib/store-codec";
import { decodeSnapshot, encodeSnapshot, snapshotRoles } from "./session-snapshot.mjs";
import { Channel, topic } from "@lib/orchestrator/protocol";
import { nodeId } from "@lib/orchestrator/graph-contract";
import { parsePane } from "@lib/projection/descriptor";
import { mirrorLink } from "@modules/mirror-link/contract";
import { sessionChannel } from "./session-channel";
import { prepareDecoderPsf, samePsfSelection } from "@lib/decoder-psf";
import { normalizeAxisDeg } from "@modules/mirror-link/scan";
import { scanResidual } from "@modules/mirror-link/residual";
import { eyeScanPlan, nominalScan, planPath, scanScope } from "@modules/mirror-link/scan-program";

async function load(path) {
  const response = await fetch(new URL(path, document.baseURI));
  if (!response.ok) throw new Error(`Could not load ${path} (${response.status})`);
  return response;
}
const params = new URLSearchParams(location.search);
const kind = params.get("kind");
const connected = !params.has("missing");
const windowDemo = import.meta.env.MODE === "internal-window-demo";
const sparsePsfCapture = params.has("capture") && params.has("sparsePsf");
const actionDelay = () => new Promise(resolve => setTimeout(resolve, 300));
const inspectSide = ["decoder-right", "checker-right"].includes(kind) ? "R"
  : ["decoder-left", "checker-left"].includes(kind) ? "L" : null;
const decoderWindow = side => side === "L" ? "decoder-left" : "decoder-right";
const generation = params.get("demoGeneration");
async function getHostedChildSnapshot() {
  return await new Promise((resolve, reject) => {
    function initialize(event) {
      if (event.source !== window.parent || event.origin !== location.origin
        || event.data?.kind !== "fovea-demo:init-child" || event.data.generation !== generation) return;
      window.removeEventListener("message", initialize);
      clearTimeout(timeout);
      resolve(event.data.snapshot);
    }
    const timeout = setTimeout(() => {
      window.removeEventListener("message", initialize);
      reject(new Error("The parent did not supply the frozen checker snapshot."));
    }, 8000);
    window.addEventListener("message", initialize);
    window.parent.postMessage({ kind: "fovea-demo:child-ready", generation, child: kind }, location.origin);
  });
}
async function getStandaloneChildSnapshot(id) {
  const channel = new BroadcastChannel("fovea-demo:checker:" + id);
  try {
    return await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("The frozen checker snapshot expired.")), 8000);
      channel.onmessage = ({ data }) => {
        if (data?.kind !== "init") return;
        clearTimeout(timeout);
        resolve(data.snapshot);
      };
      channel.postMessage({ kind: "ready" });
    });
  } finally {
    channel.close();
  }
}

function openStandaloneChild(snapshot, child) {
  const id = crypto.randomUUID();
  const channel = new BroadcastChannel("fovea-demo:checker:" + id);
  const timeout = setTimeout(() => channel.close(), 8000);
  channel.onmessage = ({ data }) => {
    if (data?.kind !== "ready") return;
    clearTimeout(timeout);
    channel.postMessage({ kind: "init", snapshot });
    channel.close();
  };
  window.open(`?kind=${child}&inspection=${id}`, "_blank", "noopener");
}

const variant = params.get("snapshot");
if (variant && !/^[\w-]+$/.test(variant)) throw new Error("Invalid replay snapshot name");
const inspectionId = params.get("inspection");
const encodedReplay = inspectSide && !params.has("standaloneInspector") && generation && window.parent !== window
  ? await getHostedChildSnapshot()
  : inspectSide && inspectionId ? await getStandaloneChildSnapshot(inspectionId)
  : variant ? await (await load(`snapshots/${variant}.json`)).json() : null;
const replay = encodedReplay ? decodeSnapshot(encodedReplay) : null;
const manifest = replay ? null : await (await load("readouts.json")).json();
const checkerMode = replay ? !!replay.telemetry.checker.R : params.has("checker") || !!inspectSide;
const ringMode = params.has("ring");
const emptyMode = params.has("empty");
const scene = {
  L: inspectSide === "L" ? "checker" : ringMode ? "ring" : emptyMode ? "blank" : "wide",
  C: "blank",
  R: checkerMode ? "checker" : ringMode ? "partial-ring" : emptyMode ? "blank" : "tall",
};
const name = "mirror-link";
const eyes = ["L", "R"];
const cameraRoles = snapshotRoles;
const channels = 4;
const frameReferences = replay?.frames ?? Object.fromEntries(cameraRoles.map(side => {
  const preset = manifest.frames[scene[side]];
  const { width, height } = preset;
  const source = manifest.results[scene[side]].readout.source;
  return [side, {
    role: side, scene: scene[side], file: preset.file,
    seq: source.seqExact, deviceTimestamp: source.deviceTimestampExact,
    originX: source.originX ?? 0, originY: source.originY ?? 0,
    spec: { width, height, channels, stride: width * channels, bytesPerFrame: width * height * channels,
      ringDepth: 3, dtype: "U8", pixelFormat: "RGBA8" },
  }];
}));
const { width, height } = frameReferences.C.spec;
const loadPixels = async side => {
  const frame = frameReferences[side];
  const { width, height } = frame.spec;
  const gray = new Uint8Array(await (await load(frame.file)).arrayBuffer());
  const sha256 = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", gray)),
    value => value.toString(16).padStart(2, "0")).join("");
  if (frame.sha256 && frame.sha256 !== sha256) throw new Error("Snapshot raster differs from captured input");
  frame.sha256 = sha256;
  const pixels = new Uint8Array(width * height * channels);
  if (gray.length * channels !== pixels.length) throw new Error("Invalid simulator raster size");
  for (let i = 0, p = 0; i < gray.length; i++, p += channels) {
    pixels[p] = pixels[p + 1] = pixels[p + 2] = gray[i];
    pixels[p + 3] = 255;
  }
  return [side, pixels];
};
const frames = Object.fromEntries(await Promise.all(cameraRoles.map(loadPixels)));
const state = structuredClone({ ...mirrorLink.state, ...replay?.session });
if (!replay) {
  if (connected) state.serials = { L: "virtual-L", C: "virtual-C", R: "virtual-R" };
  state.scan_synced = false;
  state.decoder_eyes = {
    L: { enabled: true, kind: "pixels", view: "off" },
    R: { enabled: true, kind: checkerMode ? "checker" : "pixels", view: "off" },
  };
  for (const side of eyes) {
    const profile = state.scan_profiles[side];
    profile.scan_mode = ringMode && !(side === "R" && checkerMode) ? "ellipse" : "sawtooth";
    profile.scan_hz = manifest.frames[scene[side]].hz;
    profile.scan_axis_deg = side === "L" && !ringMode ? -90 : 0;
    profile.scan_phase = Number(params.get("phase") ?? 0) * Math.PI / 180;
    if (params.has("reversed") && side === "L") profile.scan_axis_deg = normalizeAxisDeg(profile.scan_axis_deg + 180);
    if (ringMode) profile.scan_amp = .6;
    state.display_profiles[side].preview_gain = 2.3;
    for (const mode of Object.keys(state.display_profiles[side].scan_gains)) {
      state.display_profiles[side].scan_gains[mode] = 2.3;
    }
  }
}
const checkerResult = manifest?.results.checker;
const checkerReadout = replay?.telemetry.checker.R ?? (checkerMode ? checkerResult?.readout : null);
let nextInspection = 0;
const inspections = { L: null, R: null };

const readouts = replay?.telemetry.ring ?? Object.fromEntries(eyes.map(side => {
  const result = manifest.results[scene[side]].readout;
  if (side === "R" && checkerMode) return [side, null];
  // The one shared blank file has no role-dependent decoder data.
  return [side, scene[side] === "blank" ? { ...result, source: { ...result.source, role: side } } : result];
}));
const volt = replay ? structuredClone(replay.telemetry.volt) : { L: { x: 23, y: -17 }, R: { x: -27, y: 11 } };
/** `?reach=0.92&span=0.66&ringing=8`: the size flown and exposed as parts of the size asked, and the ringing in fovea pixels. */
const FOCAL_PX = 20_000, PX_D = 6;
const share = key => Number(params.get(key) ?? 1);
const ringingPx = Number(params.get("ringing")) || 0;
const flownResidual = scanResidual({
  reach: share("reach"), span: share("span"), departures: [{ rad: ringingPx / FOCAL_PX, d: ringingPx * PX_D }], focalPx: FOCAL_PX,
});
function scanState(side) {
  const profile = state.scan_profiles[side];
  const plan = eyeScanPlan(profile);
  const drawn = nominalScan(plan);
  const scope = scanScope(drawn, true);
  const toVolts = ({ x, y }) => ({ x: volt[side].x + x * 55 * 180 / Math.PI, y: volt[side].y + y * 55 * 180 / Math.PI });
  return {
    plan,
    scan: {
      mode: plan.mode, hz: plan.hz, amp_deg: profile.scan_amp, period_us: drawn.periodUs,
      windows: drawn.windows.map(m => ({ t_offset_us: m.tOffsetUs, pulse_us: m.pulseUs })),
      valid_fraction: drawn.validFraction, fastest: false,
      residual: flownResidual,
      exposure_mode: "TriggerWidth", exposure_us: { L: 0, R: 0 },
      frame_rate: { L: plan.hz, R: plan.hz }, mismatch: false, mismatch_reason: null,
    },
    scope,
    path: planPath(plan, 48).offsets.map(toVolts),
  };
}
function frozenScan(side) {
  if (!scanning) return null;
  const { plan, scope } = scanState(side);
  return {
    state: structuredClone(plan.profile), scope, timed: false, exposure: null,
    program: { shape: plan.shape, period_us: plan.periodUs },
    provenance: { scope: "applied-at-freeze", exact_frame_match: false, captured_at_ns: "0", revision: 1, run_id: 1 },
  };
}
const rolesByPipe = new Map(connected ? cameraRoles.map(side => [nodeId.convert(state.serials[side]), side]) : []);
const ui = {
  drawerHeight: Number(params.get("drawer")) || 0,
  sampleGrid: { L: params.has("grid"), R: params.has("grid") },
  ...replay?.ui,
};
const psfFocus = { L: null, R: null };
const psfCache = { L: null, R: null };
let psfVisible = ui.drawerHeight > 0;
let checkerFailure;
function withPsf(side, readout) {
  if (side === "R" && checkerFailure && readout) {
    const previous = psfCache.R?.value ?? readout;
    psfCache.R = null;
    return { ...previous, ok: false, reason: checkerFailure, cells: [] };
  }
  const focus = psfFocus[side], options = state.decoder_eyes[side];
  if (!readout?.ok || !psfVisible || !scanning || !focus || !options.enabled || options.kind !== "checker") {
    psfCache[side] = null;
    return readout;
  }
  if (!readout.cells.some(cell => samePsfSelection(cell, focus.selectedCell))) return readout;
  const cached = psfCache[side];
  if (cached?.readout === readout && cached.focus === focus) return cached.value;
  const { width, height, seq, seqExact } = readout.source;
  const image = { data: frames[side], width, height, channels };
  const result = prepareDecoderPsf(image, readout.cells)(focus.selectedCell);
  const value = result ? { ...readout, psf: { seq, seqExact, ...focus, tile: result.tile } } : readout;
  psfCache[side] = { readout, focus, value };
  return value;
}
const store = new Map(Object.entries(replay?.ui.store ?? {}));
const readStore = async (path, fallback) => {
  const key = path.join("/");
  if (!store.has(key)) store.set(key, fallback);
  return store.get(key);
};
window.virtualCapture = { initial: ui, read: () => ({ drawerHeight: ui.drawerHeight, sampleGrid: ui.sampleGrid }) };
if (sparsePsfCapture) window.virtualCapture.sparsifyMeanPsf = result => {
  if (!result?.envelope) return result;
  // Keep three isolated offsets and pin the middle trace and range bound to half scale.
  for (const [profile, min, max] of [["xProfile", "xMin", "xMax"], ["yProfile", "yMin", "yMax"]]) {
    const finite = Array.from(result.tile[profile].keys()).filter(i =>
      Number.isFinite(result.tile[profile][i]) && Number.isFinite(result.envelope[min][i]) && Number.isFinite(result.envelope[max][i]));
    const keep = [0.25, 0.5, 0.75].map(fraction => finite[Math.floor(finite.length * fraction)]);
    const mask = (values, middle) => values.map((value, i) => i === keep[1] ? middle : keep.includes(i) ? value : NaN);
    result.tile[profile] = mask(result.tile[profile], 127.5);
    result.envelope[min] = mask(result.envelope[min], 127.5);
    result.envelope[max] = mask(result.envelope[max], 191.25);
  }
  return result;
};
const provenance = replay?.provenance ?? {
  generator: manifest.generator,
  seed: manifest.seed,
  decoder: "native SHM to production vision worker",
  renderer: "production Mirror Link Vue via local replay transport",
};
let scanning = connected && (replay ? !!replay.telemetry.scan : true);
let target = replay?.telemetry.target ?? { x: width / 2, y: height / 2 };
let telemetry = replay?.telemetry;
if (inspectSide) {
  const original = replay?.inspection ?? checkerResult?.inspection;
  if (original) {
    const { cell, detail: _detail, ...rest } = original;
    const selectedCell = original.kind ? original.selectedCell : { row: cell.row, column: cell.column };
    inspections[inspectSide] = {
      ...rest,
      role: inspectSide,
      id: ++nextInspection,
      kind: original.kind ?? "checker",
      source: { ...original.source, role: inspectSide },
      cells: original.cells ?? checkerReadout?.cells ?? [cell],
      selectedCell,
      pixels: frames[inspectSide],
      previewInverted: original.previewInverted ?? state.display_profiles[inspectSide].output_invert,
      decoderSource: original.decoderSource ?? original.source,
      scan: original.scan === undefined ? frozenScan(inspectSide) : original.scan,
      metadata: original.metadata ?? { app: name },
    };
  }
}
function currentSnapshot(side = inspectSide) {
  const preferences = window.virtualCapture.read();
  const readout = summary();
  const stripPsf = group => Object.fromEntries(eyes.map(eye => {
    const { psf: _psf, ...stable } = group[eye] ?? {};
    return [eye, group[eye] ? stable : null];
  }));
  return encodeSnapshot({
    session: structuredClone(state),
    telemetry: {
      ...readout,
      checker: stripPsf(readout.checker),
      ring: stripPsf(readout.ring),
      decoder_inspection: { L: side === "L" ? inspections.L?.id : null, R: side === "R" ? inspections.R?.id : null },
    },
    ui: { ...preferences, store: Object.fromEntries(store) },
    frames: frameReferences,
    inspection: side ? inspections[side] : null,
    provenance,
  });
}

/** `?fault=LR`: the cameras whose streams failed. */
const streamFaults = Object.fromEntries([...(params.get("fault") ?? "")].map(role => [role, "[Aravis] sample device error"]));

/** `?settling`: held as during a drag. */
const heldSettling = params.has("settling");
let settling;

function summary() {
  if (telemetry) return {
    ...telemetry,
    checker: Object.fromEntries(eyes.map(side => [side, withPsf(side, telemetry.checker[side])])),
    decoder_inspection: { L: inspections.L?.id ?? null, R: inspections.R?.id ?? null },
  };
  const L = scanState("L"), R = scanState("R");
  const checker = checkerMode && state.decoder_eyes.R.enabled && state.decoder_eyes.R.kind === "checker"
    ? withPsf("R", checkerReadout) : null;
  return {
    ...mirrorLink.telemetry,
    ready: connected,
    vergence_status: state.auto_vergence ? (scanning ? "paused: scanning" : "no calibration") : "off",
    target,
    stream_faults: streamFaults,
    scan_settling: scanning && (heldSettling || settling !== undefined),
    scan: scanning ? L.scan : null,
    scan_eyes: { L: scanning ? L.scan : null, R: scanning ? R.scan : null },
    scan_max_hz: connected ? { L: 120, R: 83.237 } : mirrorLink.telemetry.scan_max_hz,
    gain_range: { min: 0, max: 22 },
    eye_gain_ranges: { L: { min: 0, max: 24 }, R: { min: 0, max: 22 } },
    checker: { L: null, R: checker },
    decoder_inspection: { L: inspections.L?.id ?? null, R: inspections.R?.id ?? null },
    ring: Object.fromEntries(eyes.map(side => [side,
      scanning && state.decoder_eyes[side].enabled && state.decoder_eyes[side].kind === "pixels" ? readouts[side] : null,
    ])),
    volt: { ...volt },
    scan_path: { L: L.path, R: R.path },
    scan_path_closed: eyes.every(side => state.scan_profiles[side].scan_mode === "ellipse"),
    scan_scope: { L: L.scope, R: R.scope },
  };
}
window.addEventListener("message", event => {
  if (event.data?.kind !== "fovea:shm:init") return;
  const port = event.ports[0];
  port.onmessage = ({ data }) => {
    if (data.kind !== "fovea:pipe:read") return;
    const { id, buffer, lastSeq, shmName } = data;
    const side = rolesByPipe.get(shmName);
    const frame = frameReferences[side];
    // The wide camera free-runs; a capture keeps the frame its provenance names.
    const elapsed = side === "C" && !params.has("capture") ? Math.floor(performance.now() / 500) : 0;
    const seq = frame && BigInt(frame.seq) + BigInt(elapsed);
    const fresh = frame && lastSeq < seq;
    if (fresh) new Uint8Array(buffer).set(frames[side]);
    port.postMessage({ kind: "fovea:pipe:read-done", id, buffer,
      ...(fresh ? { seq, width: frame.spec.width, height: frame.spec.height,
        gen: 1, originX: frame.originX, originY: frame.originY, deviceTimestamp: BigInt(frame.deviceTimestamp) } : {}) }, [buffer]);
  };
});
const noop = () => () => {};
const saveProbe = params.has("capture") ? { reads: 0, exports: [] } : null;
if (saveProbe) window.virtualInspectionSave = saveProbe;
function openHostedScene(scene, toggle = false) {
  if (generation && window.parent !== window) {
    window.parent.postMessage({ kind: "fovea-demo:open-scene", generation, scene, toggle }, location.origin);
  }
}
if (generation && window.parent !== window) {
  window.close = () => window.parent.postMessage({ kind: "fovea-demo:close-scene", generation }, location.origin);
}
const { installConnectorFixture } = await import("./connector-fixture");
window.foveaBridge = new Proxy({
  showExportSaveDialog: async (basename, extension) => saveProbe ? `${basename}.${extension}` : null,
  getTeleCanvasTarget: async () => ({ mode: "client", url: "" }),
  onStoreChanged: noop,
  openProfilerWindow: () => openHostedScene("profiler"),
  openTeleCanvasWindow: () => openHostedScene("telecanvas"),
  openConnectorWindow: () => openHostedScene("connector"),
  openProjectionWindow: pane => {
    if (!generation || window.parent === window) return;
    const source = parsePane(pane)?.source;
    const fixtureRole = source?.kind === "pipe" ? rolesByPipe.get(source.id) : undefined;
    window.parent.postMessage({ kind: "fovea-demo:open-scene", generation, scene: "projection", pane, fixtureRole }, location.origin);
  },
  toggleDebugWindow: (_session, child) => child === "capture" && openHostedScene("capture", true),
  openDebugWindow: (session, child) => {
    if (session !== name || !["decoder-left", "decoder-right"].includes(child)) return;
    const side = child === "decoder-left" ? "L" : "R";
    if (!inspections[side]) return;
    const snapshot = currentSnapshot(side);
    if (generation && window.parent !== window) {
      // Existing hosted documentation links still use the checker scene names.
      const hostedChild = side === "L" ? "checker-left" : "checker-right";
      window.parent.postMessage({ kind: "fovea-demo:open-child", generation, child: hostedChild, snapshot }, location.origin);
    } else {
      openStandaloneChild(snapshot, child);
    }
  },
  fitDecoderInspector: layout => {
    if (saveProbe) saveProbe.layout = layout;
    if (inspectSide && generation && window.parent !== window) {
      window.parent.postMessage({ kind: "fovea-demo:fit-inspector", generation, layout }, location.origin);
    }
  },
  onOrchestratorDown: noop,
  onWindowState: noop,
  readStore,
  readStoreOnce: readStore,
  patchStore: async (path, encodedOps) => {
    const key = path.join("/");
    store.set(key, wireEncode(applyOps(wireDecode(store.get(key)), wireDecode(encodedOps))));
  },
  ...createSaveRun("mirror-link", () => "/tmp/virtual-mirror-link"),
  resolvePath: async (...segments) => segments.join("/"),
  connectOrchestrator: () => {
    const { port1, port2 } = new MessageChannel();
    const ch = new Channel({ post: (data, transfer) => port1.postMessage(data, transfer ?? []),
      onMessage: fn => port1.onmessage = event => fn(event.data), close: () => port1.close() });
    const fixture = sessionChannel(ch, name, { state, contract: mirrorLink, onWrite: key => { if (key === "scan_profiles") settle(); emitTelemetry(); } });
    ch.on(topic.subscribe, ({ name: session }) => {
      if (session === name) {
        for (const [key, value] of Object.entries(state)) ch.emit(topic.state(name), { key, value });
        fixture.telemetry(summary());
      }
      if (session === "pipes") {
        const pipes = Object.fromEntries([...rolesByPipe].map(([id, side]) =>
          [id, { epoch: 1, spec: { ...frameReferences[side].spec, id } }]));
        ch.emit(topic.state("pipes"), { key: "pipes", value: pipes });
      }
    });
    const emitTelemetry = (preserveReplay = false) => {
      if (!preserveReplay) telemetry = null;
      fixture.telemetry(summary());
    };
    if (params.has("capture") && params.has("checkerFailures")) {
      window.virtualCapture.setCheckerFailure = reason => {
        // Carry the previous PSF in the rejected readout to verify immediate blanking.
        checkerFailure = reason;
        emitTelemetry();
      };
    }
    const { setState } = fixture;
    /** An edit of a running scan settles as the session's does. */
    const settle = () => {
      if (!scanning || params.has("capture")) return;
      clearTimeout(settling);
      settling = setTimeout(() => { settling = undefined; emitTelemetry(); }, 300);
    };
    const handle = (command, callback, preserveReplay = false) => ch.handle(topic.command(name, command), async arg => {
      const result = await callback(arg);
      emitTelemetry(preserveReplay);
      return result;
    });
    handle("startScan", async () => {
      if (windowDemo) await actionDelay();
      return (scanning = connected);
    });
    handle("stopScan", async () => {
      if (windowDemo) await actionDelay();
      scanning = false;
    });
    if (windowDemo) {
      // Exercise the actual command and acknowledgement UI using sample state.
      // The fixture has no calibration or live matching loop.
      handle("startVergence", async () => {
        await actionDelay();
        setState("auto_vergence", connected);
        return connected;
      });
      handle("stopVergence", async () => {
        await actionDelay();
        setState("auto_vergence", false);
      });
      handle("holdDof", () => {});
    }
    handle("setScanLinked", ({ linked, source }) => {
      setState("scan_synced", linked);
      if (linked) {
        const profile = state.scan_profiles[source];
        setState("scan_profiles", { L: profile, R: profile });
      }
    });
    handle("setDisplayLinked", ({ linked, source }) => {
      setState("display_synced", linked);
      if (linked) {
        const profile = state.display_profiles[source];
        setState("display_profiles", { L: profile, R: profile });
      }
    });
    handle("patchDisplayProfile", ({ side, patch }) => {
      const profiles = { ...state.display_profiles };
      for (const eye of state.display_synced ? eyes : [side]) {
        const original = profiles[eye];
        profiles[eye] = { ...original, ...patch, scan_gains: { ...original.scan_gains, ...patch.scan_gains } };
      }
      setState("display_profiles", profiles);
    });
    handle("steer", position => { target = position; settle(); });
    handle("steerEye", ({ side, pos }) => { volt[side] = pos; settle(); });
    handle("finishSteer", () => false);
    handle("setDecoderPsfVisible", ({ visible }) => {
      psfVisible = visible;
      if (!visible) psfFocus.L = psfFocus.R = null;
    }, true);
    handle("setDecoderPsfFocus", ({ side, selectedCell, requestId }) => {
      psfFocus[side] = selectedCell ? { selectedCell, requestId } : null;
      psfCache[side] = null;
    }, true);
    handle("setCheckerCapture", ({ side, armed, count }) => {
      const prior = state.checker_capture[side];
      setState("checker_capture", {
        ...state.checker_capture,
        [side]: { armed: armed ?? prior.armed, count: count ?? prior.count },
      });
    });
    handle("inspectDecoder", ({ requests }) => Object.fromEntries(eyes.flatMap(side => {
      const request = requests[side];
      if (!request) return [];
      const { frame, ...info } = request;
      const [height, width] = frame.shape;
      const seqExact = frame.meta?.shm?.seq ?? frameReferences[side].seq;
      const deviceTimestampExact = frame.meta?.frame?.deviceTimestamp ?? frameReferences[side].deviceTimestamp;
      const id = ++nextInspection;
      inspections[side] = {
        ...info, role: side, id, channels: frame.channels, metadata: { app: name, displayed_frame: frame.meta },
        source: { width, height, seq: Number(seqExact), seqExact, deviceTimestampExact,
          originX: frameReferences[side].originX, originY: frameReferences[side].originY },
        pixels: new Uint8Array(frame.data),
        scan: frozenScan(side),
      };
      return [[side, id]];
    })));
    ch.handle(topic.command("controller", "connect"), () => false);
    ch.handle(topic.command("pipes", "connectPipe"), ({ pipeId }) => ({
      pipeId, shmName: pipeId, spec: { ...frameReferences[rolesByPipe.get(pipeId)].spec, id: pipeId }, ringDepth: 3, epoch: 1,
    }));
    ch.handle(topic.command("pipes", "disconnectPipe"), () => {});
    ch.handle(topic.command(name, "getDecoderInspection"), ({ side, id }) => {
      if (saveProbe) saveProbe.reads++;
      const inspection = inspections[side];
      return inspection?.id === id ? inspection : null;
    });
    if (saveProbe) ch.handle(topic.command(name, "saveDecoderInspection"), ({ side, id, path, selectedCell }) => {
      const inspection = inspections[side];
      if (inspection?.id !== id) throw new Error("Frozen frame unavailable");
      saveProbe.exports.push({ side, id, path, selectedCell, source: inspection.source });
      return { path, metadataPath: path.replace(/\.png$/, ".json") };
    });
    window.postMessage("orchestrator:port", "*", [port2]);
  },
}, { get: (target, key) => target[key] ?? noop });
installConnectorFixture(window.foveaBridge, null);

const hosted = window.parent !== window && params.has("demoGeneration");
const { bootWindow } = await import("@src/windows/boot");
if (inspectSide) {
  const { default: DebugWindow } = await import("@src/windows/DebugWindow.vue");
  bootWindow(DebugWindow, { session: name, kind: decoderWindow(inspectSide) }, { demoChrome: hosted ? "toolbar" : undefined });
} else {
  const { default: AppWindow } = await import("@src/windows/AppWindow.vue");
  bootWindow(AppWindow, { appId: "mirror-link" }, { demoChrome: hosted ? "toolbar" : undefined });
}

// Expose read-only rectangles from the fixture itself for uncluttered capture
// clips. The capture process does not drive or inject code into the UI.
function captureMetrics() {
  const canvases = [...document.querySelectorAll(inspectSide ? ".frozen-frame canvas" : ".cameras .stream canvas")];
  const painted = canvases.length >= (inspectSide ? 1 : 3)
    && canvases.every(canvas => canvas.width && canvas.height && canvas.getContext("2d")?.getImageData(0, 0, 1, 1).data[3]);
  const sections = [...document.querySelectorAll(".decoder-column")];
  if (!painted || (ui.drawerHeight > 0 && !inspectSide && sections.length < 2)) {
    setTimeout(captureMetrics, 20);
    return;
  }
  const rect = (el) => {
    if (!el) return null;
    const { left, top, width, height } = el.getBoundingClientRect();
    return width && height ? { left, top, width, height } : null;
  };
  const controls = document.querySelector(".control-grid");
  const firstProfile = document.querySelector(".scan-profile");
  const leftPad = document.querySelector(".workspace-controls .left-pad");
  const left = sections[0]?.querySelector(".matrix"), right = sections[1]?.querySelector(".matrix");
  const dials = [...document.querySelectorAll(".dial-control [role=slider]")].map(dial => ({
    label: dial.getAttribute("aria-label"),
    value: Number(dial.getAttribute("aria-valuenow")),
    ticks: dial.querySelectorAll(".tick").length,
  }));
  const childRects = [left, right].map(matrix => rect(matrix?.querySelector(".matrix-canvas")));
  console.info("VIRTUAL_CAPTURE " + JSON.stringify({
    viewport: { width: innerWidth, height: innerHeight },
    canvases: canvases.map(canvas => ({ rect: rect(canvas), filter: getComputedStyle(canvas).filter })),
    rects: {
      controls: rect(controls), wide: rect(sections[0]), tall: rect(sections[1]),
      scope: rect(firstProfile?.querySelector(".scope")),
      dial: rect(firstProfile?.querySelector(".scan-pattern")),
      pad: rect(leftPad?.querySelector(".position-pad > .ui-pos-view")),
    },
    matrix: [rect(left), rect(right)].map((viewport, i) => ({ viewport, content: childRects[i] })),
    dials,
    grid: [...document.querySelectorAll(".sample-grid-button")].map(button => button.getAttribute("aria-pressed")),
    sampleOverlayPaths: document.querySelectorAll(".sample-grid path.grid").length,
    rawLight: controls?.textContent?.toLowerCase().includes("raw light") ?? false,
    conciseScope: !firstProfile?.querySelector(".scope p"),
    controlsParagraphs: controls?.querySelectorAll("p").length ?? 0,
    frequency: [...document.querySelectorAll(".frequency-value")].map(el => el.textContent?.trim()),
  }));
}
if (params.has("capture")) {
  window.captureMirrorLinkSnapshot = currentSnapshot;
  requestAnimationFrame(captureMetrics);
}
