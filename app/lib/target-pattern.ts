// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The calibration target: green dots on a square lattice for position, small
// ArUco markers for identity. Sized by angle, so it looks the same to the
// cameras at any distance; every feature lies on whole display pixels.
// No runtime imports: scripts/target-pattern.mjs runs this file with plain node.
// spec: docs/proposals/unified-calibration.md#31-layout

/** Where the pattern's millimetres come from. `baseline`: the pitch is assumed
 *  and the solver rescales every length to the configured `baseline_mm`. */
export type ScaleSource = "display" | "board" | "baseline" | "assumed";

export interface TargetSpec {
  /** Display resolution, device px. */
  width: number;
  height: number;
  pitchMm: number;
  scale: ScaleSource;
  /** Rough distance to the rig; it only sizes the features. */
  distanceMm: number;
  /** 0-15, named by the corner markers. */
  revision: number;
}

/** A dot's lattice cell is `id % columns`, `floor(id / columns)`. */
export interface TargetDot { id: number; u: number; v: number }
/** `u`, `v`: the center, device px. The bits span 6 modules, the light frame 8. */
export interface TargetMarker { id: number; u: number; v: number }

export interface TargetLayout extends TargetSpec {
  columns: number;
  rows: number;
  /** Dot diameter, lattice pitch and marker module, device px. */
  dot: number;
  cell: number;
  module: number;
  dots: TargetDot[];
  markers: TargetMarker[];
}

export const DICTIONARY = "4X4_250";
/** 27 inch 4K, the assumed display. */
export const DEFAULT_DISPLAY = { width: 3840, height: 2160, pitchMm: displayPitch(3840, 2160, 27) };

const DOT_RAD = 1 / 640;
const CELL_PER_DOT = 2.5;
/** Fewer display pixels than this do not draw a round dot. */
export const MIN_DOT_PX = 6;
/** Cells from one marker to the next, and the cells one takes. */
const MARKER_STEP = 6, MARKER_CELLS = 3;
export const FRAME_MODULES = 8;
export const REVISIONS = 16;
/** Markers 0-185 name a place; 186-249 name a corner and the revision. */
const FIRST_CORNER = 250 - 4 * REVISIONS;

/** The bits of DICT_4X4_250, 4 hex digits per marker, row-major, 1 = light. */
const BITS =
  "b5320f9a332d9946549e79cd9e2ec4f2fedacf56f99111a70eb72a0f24b1263e466566006c5e76af868bb02bccd5dd82fe47" +
  "9471ace4a5542123346f441557b29ecff0cb08ae0929187504ff0df61c5a17182a28328c38b224e82eeb2d3f4b64502e5013" +
  "519455685d415f9768016867612461e96b126fe567df7e1b80a083448ba2937a846c852a859c9c899fa1bb7cbc04b65bbfc8" +
  "b7abca1fc962d958d3d5cc98c7a0c537e95df925fbbbee2af74d35758aad76170acf064b2dc149d843f44f364fd369e470c7" +
  "7a6eb4eaed4ffce7fea6002500430a880a86026f001c009708370a3109c60b0109fb0b581082182d10781073127412b11af9" +
  "13060c0e0cf104330c9f0ef20efd074c0fa4072f05b50f9107db1ee414391d8015c81f8b15ba1db1208028e922a228532af0" +
  "22f72940214629b92b9c2bb238ca382e300738e73a493a65325d3b88391d3bd3264727802faa2d1425de25532f7734483ca8" +
  "3c41340d34fb369a3de0356a3d093ded3fc43f6c37ce3d5c3d7637b03f173fff48e542684a2d4160495141dd4bdf584f5a48" +
  "5816505d5afa5ab551235b8a591951354c6946c14e0b445f4e594d834d7d47d847735c855e44562b5cbb55c35f6e5feb5d12" +
  "555e6270621561c26b2063456b5c6b5b780c7acf787f798071e5717479b671d37b33646a66a86ea76e9165226dcb678d6d31";

export function displayPitch(width: number, height: number, diagonalInch: number): number {
  return (diagonalInch * 25.4) / Math.hypot(width, height);
}

/** Whether bit (row, column) of a marker is light. */
export function markerBit(id: number, row: number, column: number): boolean {
  return ((parseInt(BITS.slice(4 * id, 4 * id + 4), 16) >> (15 - 4 * row - column)) & 1) === 1;
}

/** Corner markers from the top left, clockwise. */
export function cornerMarkerId(revision: number, corner: number): number {
  return FIRST_CORNER + 4 * (((revision % REVISIONS) + REVISIONS) % REVISIONS) + corner;
}

export function markerRole(id: number): { corner: number; revision: number } | null {
  if (id < FIRST_CORNER) return null;
  return { corner: (id - FIRST_CORNER) % 4, revision: Math.floor((id - FIRST_CORNER) / 4) };
}

/** Marker cells, rows staggered by half a step, centered in the lattice. */
function markerCells(columns: number, rows: number): { c: number; r: number }[] {
  const free = (n: number) => 1 + Math.floor(((n - MARKER_CELLS) % MARKER_STEP) / 2);
  const c0 = free(columns), r0 = free(rows), cells: { c: number; r: number }[] = [];
  for (let r = r0, j = 0; r + 1 < rows; r += MARKER_STEP, j++) {
    const shifted = c0 > MARKER_STEP / 2 ? c0 - MARKER_STEP / 2 : c0 + MARKER_STEP / 2;
    for (let c = j % 2 ? shifted : c0; c + 1 < columns; c += MARKER_STEP) cells.push({ c, r });
  }
  return cells;
}

/** `pixels_coarse`: a dot has too few display pixels. `panel_small`: the four
 *  corner markers do not fit. */
export type TargetFault = "pixels_coarse" | "panel_small";

function lattice({ width, height, pitchMm, distanceMm }: TargetSpec) {
  const dot = Math.round((distanceMm * DOT_RAD) / pitchMm), cell = Math.round(CELL_PER_DOT * dot);
  let columns = Math.floor(width / cell), rows = Math.floor(height / cell);
  // The pattern covers the central part of the panel that the dictionary can name.
  while (markerCells(columns, rows).length > FIRST_CORNER + 4) {
    if (columns * height > rows * width) columns--;
    else rows--;
  }
  return { dot, cell, columns, rows };
}

export function targetFault(spec: TargetSpec): TargetFault | null {
  const { dot, columns, rows } = lattice(spec);
  if (dot < MIN_DOT_PX) return "pixels_coarse";
  return Math.min(columns, rows) < 2 * MARKER_STEP ? "panel_small" : null;
}

export function layoutTarget(spec: TargetSpec): TargetLayout {
  const fault = targetFault(spec);
  if (fault) throw new Error(fault);
  const { dot, cell, columns, rows } = lattice(spec);
  const module = Math.floor((MARKER_CELLS * cell) / (FRAME_MODULES + 0.5));
  const u0 = Math.round((spec.width - (columns - 1) * cell) / 2), v0 = Math.round((spec.height - (rows - 1) * cell) / 2);
  const cells = markerCells(columns, rows);
  const taken = new Set(cells.flatMap(({ c, r }) => [-1, 0, 1].flatMap(dr => [-1, 0, 1].map(dc => (r + dr) * columns + c + dc))));
  const dots: TargetDot[] = [];
  for (let id = 0; id < columns * rows; id++)
    if (!taken.has(id)) dots.push({ id, u: u0 + (id % columns) * cell, v: v0 + Math.floor(id / columns) * cell });
  const last = cells.length - 1;
  const corners = [0, cells.findLastIndex(p => p.r === cells[0]!.r), last, cells.findIndex(p => p.r === cells[last]!.r)];
  let place = 0;
  const markers = cells.map(({ c, r }, i) => {
    const corner = corners.indexOf(i);
    return { id: corner < 0 ? place++ : cornerMarkerId(spec.revision, corner), u: u0 + c * cell, v: v0 + r * cell };
  });
  return { ...spec, columns, rows, dot, cell, module, dots, markers };
}

/** Device px to mm on the target plane, origin at the panel's center. */
export function targetMm({ width, height, pitchMm }: TargetSpec, { u, v }: { u: number; v: number }): { x: number; y: number } {
  return { x: (u - width / 2) * pitchMm, y: (v - height / 2) * pitchMm };
}

/** A marker's 4 outer corners in the detector's order, device px. */
export function markerCorners({ module }: Pick<TargetLayout, "module">, { u, v }: TargetMarker): { u: number; v: number }[] {
  const h = 3 * module;
  return [{ u: u - h, v: v - h }, { u: u + h, v: v - h }, { u: u + h, v: v + h }, { u: u - h, v: v + h }];
}

/** Whether module (row, column) of a marker with its light frame, 8 x 8 modules, is light. */
export function frameBit(id: number, row: number, column: number): boolean {
  if (Math.min(row, column) === 0 || Math.max(row, column) === FRAME_MODULES - 1) return true;
  if (Math.min(row, column) === 1 || Math.max(row, column) === FRAME_MODULES - 2) return false;
  return markerBit(id, row - 2, column - 2);
}

function markerPath(module: number, { id, u, v }: TargetMarker): string {
  const light = (row: number, column: number) => frameBit(id, row, column);
  let path = "";
  for (let row = 0; row < FRAME_MODULES; row++)
    for (let c = 0; c < FRAME_MODULES; c++) {
      if (!light(row, c)) continue;
      let n = 1;
      while (c + n < FRAME_MODULES && light(row, c + n)) n++;
      path += `M${u + (c - 4) * module} ${v + (row - 4) * module}h${n * module}v${module}h${-n * module}z`;
      c += n;
    }
  return path;
}

/** The pattern as inner SVG. Without `unitPerPx` one unit is one device pixel, from
 *  the panel's top left; with it, the origin is the panel's center, as TeleCanvas has
 *  it, and every edge still lies between two pixels, for odd and even panel sizes. */
export function targetSvg(layout: TargetLayout, { unitPerPx, level = 1 }: { unitPerPx?: number; level?: number } = {}): string {
  const { width, height, dot, module, dots, markers } = layout;
  const place = unitPerPx === undefined ? "" : ` transform="scale(${unitPerPx}) translate(${-width / 2} ${-height / 2})"`;
  // On a wide-gamut panel sRGB green also lights the red and blue subpixels.
  return `<g${place} fill="rgb(0 ${Math.round(255 * level)} 0)" style="fill:color(display-p3 0 ${level} 0)"><path fill="#000" d="M0 0h${width}v${height}h${-width}z"/>` +
    `<path shape-rendering="crispEdges" d="${markers.map(m => markerPath(module, m)).join("")}"/>` +
    dots.map(({ u, v }) => `<circle cx="${u}" cy="${v}" r="${dot / 2}"/>`).join("") + "</g>";
}
