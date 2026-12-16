import type { ChipGridReadout, ChipGridRow, GridPoint } from "./chip-grid.js";
import type { RingReadout } from "./ring-code.js";
import { measureCameraGrid } from "./chip-grid-orientation.js";

type PackedPath = { xy: Float64Array };
type PackedRow = Omit<ChipGridRow, "path" | "sampling"> & {
  path?: PackedPath;
  sampling?: Omit<NonNullable<ChipGridRow["sampling"]>, "before" | "after"> & { before?: PackedPath; after?: PackedPath };
};
type PackedGrid = Omit<ChipGridReadout, "rows" | "traceRows" | "geometry"> & {
  rows: PackedRow[];
  traceRows?: PackedRow[];
  geometry?: Omit<NonNullable<ChipGridReadout["geometry"]>, "sampling"> & {
    sampling?: Omit<NonNullable<NonNullable<ChipGridReadout["geometry"]>["sampling"]>, "path" | "lower" | "upper"> & { path: PackedPath; lower: PackedPath; upper: PackedPath };
  };
};
export type PackedReadout = { $decoder: 1; layoutId?: number; readout: Omit<RingReadout, "grid"> & { grid?: PackedGrid } };
type LinearResult = {
  $decoderMeasurement: 1;
  layoutId: number;
  readout: Omit<RingReadout, "grid">;
  /** A row's quality followed by its double-precision confidence values. */
  measurements: Float64Array;
};
export type DecoderEyes = { L: RingReadout | null; R: RingReadout | null };
type PackedEyes = { $decoderEyes: 1; L?: PackedReadout | null; R?: PackedReadout | null };
export type DecoderEyePatch = { $decoderEyes: 1; L?: PackedReadout | LinearResult | null; R?: PackedReadout | LinearResult | null };
const sides = ["L", "R"] as const;
const packedGrids = new WeakMap<ChipGridReadout, PackedGrid>();
const packedPaths = new WeakMap<GridPoint[], PackedPath>();

/** Transport only: retain every coordinate as an exact double, with no change
 * to the readout consumed by hover, pinning, API snapshots or capture exports. */
export function packDecoderReadout(readout: RingReadout, transfer?: ArrayBuffer[]): PackedReadout {
  const grid = readout.grid;
  if (!grid) { const { grid: _grid, ...scalars } = readout; return { $decoder: 1, readout: scalars }; }
  let packed = transfer ? undefined : packedGrids.get(grid);
  if (!packed) {
    const paths = new WeakMap<GridPoint[], PackedPath>();
    const packPath = (path: GridPoint[]): PackedPath => {
      let result = paths.get(path) ?? (transfer ? undefined : packedPaths.get(path));
      if (!result) {
        const xy = new Float64Array(path.length * 2);
        for (let i = 0; i < path.length; i++) { xy[2 * i] = path[i].x; xy[2 * i + 1] = path[i].y; }
        result = { xy }; paths.set(path, result);
        if (!transfer) packedPaths.set(path, result);
        transfer?.push(xy.buffer);
      }
      return result;
    };
    const packRow = (row: ChipGridRow): PackedRow => ({ ...row,
      ...(row.path ? { path: packPath(row.path) } : {}),
      ...(row.sampling ? { sampling: { ...row.sampling,
        ...(row.sampling.before ? { before: packPath(row.sampling.before) } : {}),
        ...(row.sampling.after ? { after: packPath(row.sampling.after) } : {}),
      } } : {}),
    } as PackedRow);
    packed = { ...grid, rows: grid.rows.map(packRow),
      ...(grid.traceRows ? { traceRows: grid.traceRows.map(packRow) } : {}),
      ...(grid.geometry ? { geometry: { ...grid.geometry,
        ...(grid.geometry.sampling ? { sampling: { ...grid.geometry.sampling,
          path: packPath(grid.geometry.sampling.path), lower: packPath(grid.geometry.sampling.lower), upper: packPath(grid.geometry.sampling.upper),
        } } : {}),
      } } : {}),
    } as PackedGrid;
    // A worker transfers (and detaches) these buffers. Cache only on the host,
    // where buffers remain owned and readouts are immutable frame snapshots.
    if (!transfer) packedGrids.set(grid, packed);
  }
  return { $decoder: 1, readout: { ...readout, grid: packed } };
}

export function unpackDecoderReadout(value: RingReadout | PackedReadout): RingReadout {
  if (!("$decoder" in value)) return value;
  const { grid, ...readout } = value.readout;
  if (!grid) return readout;
  const paths = new WeakMap<PackedPath, GridPoint[]>();
  const unpackPath = (path: PackedPath): GridPoint[] => {
    let points = paths.get(path);
    if (!points) {
      points = Array.from({ length: path.xy.length / 2 }, (_, i) => ({ x: path.xy[2 * i], y: path.xy[2 * i + 1] }));
      paths.set(path, points);
      packedPaths.set(points, path);
    }
    return points;
  };
  const unpackRow = (row: PackedRow): ChipGridRow => ({ ...row,
    ...(row.path ? { path: unpackPath(row.path) } : {}),
    ...(row.sampling ? { sampling: { ...row.sampling,
      ...(row.sampling.before ? { before: unpackPath(row.sampling.before) } : {}),
      ...(row.sampling.after ? { after: unpackPath(row.sampling.after) } : {}),
    } } : {}),
  } as ChipGridRow);
  const decoded = { ...grid, rows: grid.rows.map(unpackRow),
    ...(grid.traceRows ? { traceRows: grid.traceRows.map(unpackRow) } : {}),
    ...(grid.geometry ? { geometry: { ...grid.geometry,
      ...(grid.geometry.sampling ? { sampling: { ...grid.geometry.sampling,
        path: unpackPath(grid.geometry.sampling.path), lower: unpackPath(grid.geometry.sampling.lower), upper: unpackPath(grid.geometry.sampling.upper),
      } } : {}),
    } } : {}),
  } as ChipGridReadout;
  packedGrids.set(decoded, grid);
  return { ...readout, grid: decoded };
}

export function packDecoderValues(values: Record<string, unknown>, transfer: ArrayBuffer[]): Record<string, unknown> {
  const packed = { ...values };
  for (const side of sides) if (packed[side]) packed[side] = packDecoderReadout(packed[side] as RingReadout, transfer);
  return packed;
}

/** The decoder and orchestrator share one ordered result port. Send an exact
 * linear layout when the detector fits it and measurements only during reuse.
 * Each endpoint retains at most one layout per eye. */
export function createDecoderResultPacker() {
  let sequence = 0;
  const layouts: Partial<Record<keyof DecoderEyes, { geometry: ChipGridReadout["geometry"]; id: number }>> = {};
  return (values: Record<string, unknown>, transfer?: ArrayBuffer[]): Record<string, unknown> => {
    const packed = { ...values };
    for (const side of sides) {
      const value = values[side] as RingReadout | null | undefined;
      if (value === undefined) continue;
      if (value === null) { delete layouts[side]; continue; }
      const { grid, ...readout } = value;
      if (grid?.geometry?.kind !== "linear" || grid.geometry.matrixOrientation !== "camera" ||
          !grid.aligned || !grid.traceRows) {
        packed[side] = packDecoderReadout(value, transfer);
        delete layouts[side];
        continue;
      }
      const previous = layouts[side];
      if (!previous || previous.geometry !== grid.geometry) {
        const id = ++sequence;
        packed[side] = { ...packDecoderReadout(value, transfer), layoutId: id };
        layouts[side] = { geometry: grid.geometry, id };
        continue;
      }
      const count = grid.traceRows.reduce((total, row) => total + 1 + row.confidences.length, 0);
      const measurements = new Float64Array(count);
      let offset = 0;
      for (const row of grid.traceRows) {
        measurements[offset++] = row.quality;
        measurements.set(row.confidences, offset);
        offset += row.confidences.length;
      }
      packed[side] = { $decoderMeasurement: 1, layoutId: previous.id, readout, measurements } satisfies LinearResult;
      transfer?.push(measurements.buffer);
    }
    return packed;
  };
}

export function createDecoderResultUnpacker() {
  const layouts: Partial<Record<keyof DecoderEyes, { id: number; grid: ChipGridReadout }>> = {};
  return (values: Record<string, unknown>): Record<string, unknown> => {
    const decoded = { ...values };
    for (const side of sides) {
      const value = values[side] as RingReadout | PackedReadout | LinearResult | null | undefined;
      if (value === undefined) continue;
      if (value === null) { delete layouts[side]; continue; }
      if ("$decoderMeasurement" in value) {
        const layout = layouts[side];
        if (!layout || layout.id !== value.layoutId) throw new Error("Pixels result refers to an unknown layout");
        let offset = 0;
        const measurements = layout.grid.traceRows!.map(row => {
          const quality = value.measurements[offset++];
          const confidences = new Array<number>(row.confidences.length);
          for (let i = 0; i < confidences.length; i++) confidences[i] = value.measurements[offset++];
          return { quality, confidences };
        });
        if (offset !== value.measurements.length) throw new Error("Pixels result dimensions differ from its layout");
        decoded[side] = { ...value.readout, grid: measureCameraGrid(layout.grid, measurements) };
      } else {
        const readout = unpackDecoderReadout(value);
        decoded[side] = readout;
        if ("$decoder" in value && value.layoutId !== undefined && readout.grid)
          layouts[side] = { id: value.layoutId, grid: readout.grid };
        else delete layouts[side];
      }
    }
    return decoded;
  };
}

/** Each consumer has its own layout history. Credit may coalesce intermediate
 * fits, so the patch is encoded only when it actually goes on that port. */
export function createDecoderEyePacker() {
  const pack = createDecoderResultPacker();
  return (eyes: Partial<DecoderEyes>): DecoderEyePatch => ({ $decoderEyes: 1, ...pack(eyes) });
}

export function createDecoderEyeMerger() {
  const unpack = createDecoderResultUnpacker();
  return (previous: DecoderEyes, value: DecoderEyePatch): DecoderEyes => {
    const { $decoderEyes: _mark, ...patch } = value;
    return { ...previous, ...unpack(patch) };
  };
}

/** A missing eye is unchanged; explicit null clears that eye. Initial seeds
 * omit `previous` and always include both eyes, including nulls. */
export function packDecoderEyes(eyes: DecoderEyes, previous?: DecoderEyes): PackedEyes {
  const patch: PackedEyes = { $decoderEyes: 1 };
  for (const side of sides) if (!previous || eyes[side] !== previous[side])
    patch[side] = eyes[side] ? packDecoderReadout(eyes[side]) : null;
  return patch;
}

export function packDecoderEyePatch(eyes: Partial<DecoderEyes>): PackedEyes {
  const patch: PackedEyes = { $decoderEyes: 1 };
  for (const side of sides) if (side in eyes)
    patch[side] = eyes[side] ? packDecoderReadout(eyes[side]) : null;
  return patch;
}

export function mergeDecoderEyes(previous: DecoderEyes, value: DecoderEyes | PackedEyes): DecoderEyes {
  if (!("$decoderEyes" in value)) return value;
  const eyes = { ...previous };
  for (const side of sides) if (side in value) eyes[side] = value[side] ? unpackDecoderReadout(value[side]) : null;
  return eyes;
}
