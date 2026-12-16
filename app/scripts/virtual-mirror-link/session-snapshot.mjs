// Replay files carry JSON state and references to immutable grayscale inputs.
// The frozen raster is restored by reference to its validated frame file.
export const snapshotRoles = ["L", "C", "R"];
const format = "fovea.mirror-link.snapshot";
const exact = value => typeof value === "string" && /^(0|[1-9]\d*)$/.test(value);

export function encodeSnapshot(snapshot) {
  const { inspection } = snapshot;
  const stored = inspection && (() => {
    const { pixels: _pixels, ...frozen } = inspection;
    const { selectedCell } = frozen;
    const cell = frozen.cells.find(cell => cell.row === selectedCell?.row && cell.column === selectedCell?.column);
    return { ...frozen, cell };
  })();
  return { ...snapshot, format, version: 2, inspection: stored };
}

function requireSnapshot(condition, message) {
  if (!condition) throw new Error("Invalid Mirror Link snapshot: " + message);
}

function validateSource(source, frame) {
  requireSnapshot(source && (source.role ?? frame.role) === frame.role && source.seqExact === frame.seq && source.deviceTimestampExact === frame.deviceTimestamp
    && source.width === frame.spec.width && source.height === frame.spec.height
    && (source.originX ?? 0) === frame.originX && (source.originY ?? 0) === frame.originY,
  "decoder source does not match its frame");
}

export function decodeSnapshot(snapshot) {
  requireSnapshot(snapshot?.format === format && [1, 2].includes(snapshot.version), "unsupported format or version");
  const { session, telemetry, ui, frames, inspection, provenance } = snapshot;
  requireSnapshot(session?.serials && session.scan_profiles && session.display_profiles && telemetry?.checker
    && telemetry.ring && Number.isFinite(ui?.drawerHeight) && ui.drawerHeight >= 0
    && ["L", "R"].every(side => typeof ui.sampleGrid?.[side] === "boolean")
    && ui.store && Object.values(ui.store).every(value => typeof value === "string")
    && typeof provenance?.generator === "string", "missing replay state");
  for (const side of snapshotRoles) {
    const frame = frames?.[side];
    const spec = frame?.spec;
    requireSnapshot(frame?.role === side && /^[\w-]+\.gray$/.test(frame.file)
      && /^[a-f0-9]{64}$/.test(frame.sha256) && exact(frame.seq) && exact(frame.deviceTimestamp)
      && Number.isSafeInteger(frame.originX) && Number.isSafeInteger(frame.originY)
      && spec?.channels === 4 && spec.dtype === "U8" && spec.pixelFormat === "RGBA8"
      && Number.isSafeInteger(spec.width) && spec.width > 0
      && Number.isSafeInteger(spec.height) && spec.height > 0
      && spec.stride === spec.width * spec.channels && spec.bytesPerFrame === spec.stride * spec.height,
    "invalid frame reference for " + side);
    for (const readout of [telemetry.ring[side], telemetry.checker[side]]) {
      if (readout) validateSource(readout.source, frame);
    }
  }
  if (!inspection) return snapshot;
  const frame = frames[inspection.role];
  if (snapshot.version === 2) {
    requireSnapshot(frame && telemetry.decoder_inspection?.[inspection.role] === inspection.id, "missing inspection frame or id");
    validateSource(inspection.source, frame);
    requireSnapshot(["pixels", "checker"].includes(inspection.kind) &&
      inspection.channels === frame.spec.channels && Array.isArray(inspection.cells) &&
      (inspection.selectedCell === null || inspection.cells.some(cell =>
        cell.row === inspection.selectedCell?.row && cell.column === inspection.selectedCell?.column)),
    "invalid decoder inspection");
    return snapshot;
  }
  requireSnapshot(frame && telemetry.checker_inspection?.[inspection.role] === 1, "missing inspection frame or id");
  validateSource(inspection.source, frame);
  const activeSource = telemetry.checker[inspection.role]?.source;
  requireSnapshot(activeSource && inspection.source.contextId === activeSource.contextId
    && inspection.source.layoutId === activeSource.layoutId, "inspection belongs to a different checker layout");
  return snapshot;
}
