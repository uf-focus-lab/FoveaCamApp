#!/usr/bin/env node
// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// convert.mjs <model folder> <assembly.json> <parts.json> <duo.glb>
// Makes the rig's display model of what `cadjs build` leaves: `assembly.json` (which bodies, where,
// their looks) and the meshes in the model folder's `.cadjs`. See README.md: the model is private.

import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MeshoptSimplifier } from "meshoptimizer";

const [folder, assemblyFile, partsFile, output] = process.argv.slice(2);
if (!output) throw new Error("Usage: convert.mjs <model folder> <assembly.json> <parts.json> <duo.glb>");
const assembly = JSON.parse(readFileSync(assemblyFile, "utf8"));

/** Millimetres a simplified surface may be off, and how much a turned normal counts as such. */
const TOLERANCE = 0.12, NORMAL_WEIGHT = 0.25;
/** The hidden-face test: view directions, pixels across a view, and how deep a surface still counts as in front, mm. */
const DIRECTIONS = 48, PIXELS = 768, DEPTH_SLACK = 0.6;

// ---- which CAD body is which part ---------------------------------------------

/** From the parts file, private like the model: the bodies of each part, the rest being `body`; second
 *  copies in one place, which would flicker, as copy and original; and the turn, degrees about Z, that
 *  the rig stands at in the CAD. */
const parts = JSON.parse(readFileSync(partsFile, "utf8")), { nodes: NODES, copies: COPIES, turn: TURN } = parts;
for (const name of ["backpack", "centre", "left", "right"]) if (!NODES[name]?.length) throw new Error(`${partsFile} names no body of ${name}`);
if (!Number.isFinite(TURN)) throw new Error(`${partsFile} names no turn`);
const GLASS = { color: "#13213a", roughness: 0.05, metalness: 0, opacity: 0.45 };
const COATED = { color: "#0b1830", roughness: 0.04, metalness: 0.5 };
const LETTERS = { color: "#26282a", roughness: 0.72, metalness: 0.04 };

const nameOf = (entry) => entry.path.at(-1);
const entries = new Map(assembly.entries.map((entry) => [nameOf(entry), entry]));
const missing = [...Object.values(NODES).flat(), ...Object.keys(COPIES)].filter((name) => !entries.has(name));
if (missing.length) throw new Error(`Not in the assembly any more: ${missing.join(", ")}`);
for (const [copy, original] of Object.entries(COPIES)) {
  const [a, b] = [entries.get(copy), entries.get(original)];
  if (a.triangles !== b.triangles || a.center.some((v, i) => Math.abs(v - b.center[i]) > 0.01)) throw new Error(`${copy} is no copy of ${original} any more`);
  entries.delete(copy);
}
const nodeOf = (name) => Object.keys(NODES).find((node) => NODES[node].includes(name)) ?? "body";

// ---- geometry -------------------------------------------------------------------

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (a) => { const n = Math.hypot(...a) || 1; return [a[0] / n, a[1] / n, a[2] / n]; };
/** `p` turned by `degrees` about `axis` through the origin. */
function turned(p, degrees, axis) {
  const angle = degrees * Math.PI / 180, c = Math.cos(angle), s = Math.sin(angle), k = unit(axis), across = cross(k, p), along = dot(k, p) * (1 - c);
  return p.map((v, i) => v * c + across[i] * s + k[i] * along);
}
/** CAD (Z up, looking along Y turned by TURN) to glTF (Y up, looking along Z). */
const toView = (p) => { const [x, y, z] = turned(p, -TURN, [0, 0, 1]); return [-x, z, y]; };

/** A part's triangles where the assembly puts them: vertices, normals and triples of indices. */
function placed({ digest, vertices, triangles, transforms }) {
  const cache = join(folder, ".cadjs"), file = readdirSync(cache).find((name) => name.endsWith(`-${digest}.bin`));
  if (!file) throw new Error(`No mesh for ${digest}`);
  const data = readFileSync(join(cache, file)), start = 4 + data.readUInt32LE(0);
  const floats = (at) => new Float32Array(data.buffer.slice(data.byteOffset + at, data.byteOffset + at + vertices * 12));
  const position = floats(start), normal = floats(start + vertices * 12);
  const indices = data.subarray(start + vertices * 24, start + vertices * 24 + triangles * 12);
  const place = (p) => transforms.reduce((q, { pivot, rotations, translation }) => {
    q = sub(q, pivot);
    for (const [degrees, axis] of rotations) q = turned(q, degrees, axis);
    return q.map((v, i) => v + pivot[i] + translation[i]);
  }, p);
  const turn = (n) => transforms.reduce((q, { rotations }) => rotations.reduce((r, [degrees, axis]) => turned(r, degrees, axis), q), n);
  const points = [], normals = [], faces = [];
  for (let i = 0; i < vertices; i++) {
    points.push(toView(place([position[3 * i], position[3 * i + 1], position[3 * i + 2]])));
    normals.push(toView(turn([normal[3 * i], normal[3 * i + 1], normal[3 * i + 2]])));
  }
  for (let i = 0; i < triangles; i++) faces.push([0, 4, 8].map((at) => indices.readUInt32LE(12 * i + at)));
  return { points, normals, faces };
}

/** The faces in each plane, the largest plane first. */
function planes({ points, faces }) {
  const found = new Map();
  for (const face of faces) {
    const [a, b, c] = face.map((i) => points[i]), n = cross(sub(b, a), sub(c, a)), area = Math.hypot(...n) / 2;
    if (area < 1e-6) continue;
    const normal = unit(n), key = [...normal, dot(normal, a)].map((v) => Math.round(v * 100)).join();
    const plane = found.get(key) ?? { normal, at: dot(normal, a), area: 0, faces: [] };
    plane.area += area;
    plane.faces.push(face);
    found.set(key, plane);
  }
  return [...found.values()].sort((a, b) => b.area - a.area);
}

/** A part as pieces of one look each: windows and letters are no bodies of their own in the CAD. */
function pieces(entry) {
  const mesh = placed(entry), look = { color: entry.color, roughness: entry.roughness ?? 0.6, metalness: entry.metalness ?? 0, opacity: entry.opacity ?? 1 };
  if (entry.texture === "glass") return [{ ...mesh, look: GLASS }];
  if (entry.texture === "objective") {
    const flat = planes(mesh), through = nodeOf(nameOf(entry)) !== "centre";
    const front = flat.find(({ normal }) => normal[2] > 0.9), back = through && flat.find(({ normal }) => normal[2] < -0.9);
    const window = new Set([...(front?.faces ?? []), ...(back ? back.faces : [])]);
    return [{ ...mesh, faces: mesh.faces.filter((face) => !window.has(face)), look }, { ...mesh, faces: [...window], look: through ? GLASS : COATED }];
  }
  if (entry.texture === "inlay") {
    // The letters reach into the cover behind the plaque; their ends are brought to its face.
    const [{ normal, at }] = planes(mesh), depth = mesh.points.map((p) => dot(p, normal)), low = depth.reduce((a, b) => Math.min(a, b));
    const letters = mesh.faces.filter((face) => face.every((i) => depth[i] < low + 0.05)).map(([a, b, c]) => [a, c, b]);
    return [{ ...mesh, look }, {
      points: mesh.points.map((p, i) => p.map((v, k) => v + (at + 0.05 - depth[i]) * normal[k])), normals: mesh.points.map(() => normal), faces: letters, look: LETTERS,
    }];
  }
  return [{ ...mesh, look }];
}

// ---- fewer triangles --------------------------------------------------------------

function simplified({ points, normals, faces }) {
  const used = new Map(), at = (i) => used.get(i) ?? used.set(i, used.size).get(i);
  const indices = Uint32Array.from(faces.flat(), at), kept = [...used.keys()];
  const [fewer] = MeshoptSimplifier.simplifyWithAttributes(indices, Float32Array.from(kept.flatMap((i) => points[i])), 3,
    Float32Array.from(kept.flatMap((i) => normals[i])), 3, [NORMAL_WEIGHT, NORMAL_WEIGHT, NORMAL_WEIGHT], null, 0, TOLERANCE, ["ErrorAbsolute"]);
  const result = [];
  for (let i = 0; i < fewer.length; i += 3) result.push([fewer[i], fewer[i + 1], fewer[i + 2]]);
  return { points: kept.map((i) => points[i]), normals: kept.map((i) => normals[i]), faces: result };
}

/** Marks what is seen from somewhere. A part is hidden by the body and by itself, not by another
 *  part that can turn into a ghost; glass hides nothing. */
function markSeen(groups, size) {
  const scale = PIXELS / (2 * size), solid = groups.filter(({ look }) => !(look.opacity < 1));
  for (const group of groups) group.seen = new Uint8Array(group.faces.length);
  for (let k = 0; k < DIRECTIONS; k++) {
    const y = 1 - (2 * k + 1) / DIRECTIONS, ring = Math.sqrt(1 - y * y), turn = k * Math.PI * (3 - Math.sqrt(5));
    const eye = [ring * Math.cos(turn), y, ring * Math.sin(turn)], right = unit(cross(Math.abs(y) > 0.9 ? [1, 0, 0] : [0, 1, 0], eye)), up = cross(eye, right);
    const seenAt = (p) => [(dot(p, right) + size) * scale, (dot(p, up) + size) * scale, dot(p, eye)];
    for (const group of groups) group.flat = group.points.map(seenAt);
    const depths = {};
    for (const { node, faces, flat } of solid) {
      const depth = depths[node] ??= new Float32Array(PIXELS * PIXELS).fill(-Infinity);
      for (const face of faces) cover(depth, ...face.map((i) => flat[i]));
    }
    for (const { node, faces, flat, seen } of groups) {
      const front = [depths.body, depths[node]];
      faces.forEach((face, i) => { seen[i] ||= visible(front, ...face.map((j) => flat[j])); });
    }
  }
}
function cover(depth, a, b, c) {
  const area = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  if (area <= 0) return; // turned away
  const [x0, x1] = [Math.max(0, Math.ceil(Math.min(a[0], b[0], c[0]) - 0.5)), Math.min(PIXELS - 1, Math.floor(Math.max(a[0], b[0], c[0]) - 0.5))];
  const [y0, y1] = [Math.max(0, Math.ceil(Math.min(a[1], b[1], c[1]) - 0.5)), Math.min(PIXELS - 1, Math.floor(Math.max(a[1], b[1], c[1]) - 0.5))];
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
    const px = x + 0.5, py = y + 0.5;
    const u = ((b[0] - px) * (c[1] - py) - (b[1] - py) * (c[0] - px)) / area, v = ((c[0] - px) * (a[1] - py) - (c[1] - py) * (a[0] - px)) / area, w = 1 - u - v;
    if (u < 0 || v < 0 || w < 0) continue;
    const z = u * a[2] + v * b[2] + w * c[2], at = y * PIXELS + x;
    if (z > depth[at]) depth[at] = z;
  }
}
/** Whether any of the points spread over a triangle, 4 pixels apart, has nothing in front. */
function visible(front, a, b, c) {
  if ((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]) <= 0) return 0;
  const side = Math.max(Math.hypot(b[0] - a[0], b[1] - a[1]), Math.hypot(c[0] - b[0], c[1] - b[1]), Math.hypot(a[0] - c[0], a[1] - c[1]));
  const n = Math.max(1, Math.min(48, Math.ceil(side / 4)));
  for (let i = 0; i < n; i++) for (let j = 0; j < n - i; j++) {
    const u = (i + 1 / 3) / n, v = (j + 1 / 3) / n, w = 1 - u - v;
    const [x, y, z] = [0, 1, 2].map((k) => u * a[k] + v * b[k] + w * c[k]), at = Math.floor(y) * PIXELS + Math.floor(x);
    if (front.every((depth) => !depth || !(depth[at] > z + DEPTH_SLACK))) return 1;
  }
  return 0;
}

// ---- one file ---------------------------------------------------------------------

const linear = (hex, i) => { const v = parseInt(hex.slice(1 + 2 * i, 3 + 2 * i), 16) / 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };

/** Positions in 16 bits and normals in 8, as KHR_mesh_quantization reads them. */
function encode(groups, center, size) {
  const chunks = [], json = {
    asset: { version: "2.0", generator: "rig-model/convert.mjs", extras: {
      geometry: assembly.check.geometry, parts,
      sources: Object.fromEntries(readdirSync(folder).filter((name) => name.endsWith(".ts")).sort().map((name) => [name, statSync(join(folder, name)).mtime.toISOString()])),
    } },
    extensionsUsed: ["KHR_mesh_quantization"], extensionsRequired: ["KHR_mesh_quantization"],
    scene: 0, scenes: [{ nodes: [] }], nodes: [], meshes: [], materials: [], accessors: [], bufferViews: [], buffers: [],
  };
  let length = 0;
  const looks = new Map(), store = (array, view, accessor) => {
    const bytes = Buffer.from(array.buffer, array.byteOffset, array.byteLength), padding = -bytes.length & 3;
    json.bufferViews.push({ buffer: 0, byteOffset: length, byteLength: bytes.length, ...view });
    chunks.push(bytes, Buffer.alloc(padding));
    length += bytes.length + padding;
    return json.accessors.push({ bufferView: json.bufferViews.length - 1, ...accessor }) - 1;
  };
  for (const node of [...Object.keys(NODES), "glass", "body"]) {
    const primitives = groups.filter((group) => group.node === node).map(({ points, normals, faces, look }) => {
      const table = new Map(), position = [], normal = [], indices = [];
      for (const face of faces) for (const i of face) {
        const p = points[i].map((v, k) => Math.round((v - center[k]) / size * 32767)), n = unit(normals[i]).map((v) => Math.round(v * 127)), key = [...p, ...n].join();
        if (!table.has(key)) { table.set(key, table.size); position.push(...p, 0); normal.push(...n, 0); }
        indices.push(table.get(key));
      }
      const every = (k) => position.filter((_, i) => i % 4 === k);
      const range = (pick) => [0, 1, 2].map((k) => every(k).reduce((a, b) => pick(a, b)));
      const key = JSON.stringify(look);
      if (!looks.has(key)) looks.set(key, json.materials.push({
        pbrMetallicRoughness: { baseColorFactor: [0, 1, 2].map((i) => linear(look.color, i)).concat(look.opacity ?? 1), metallicFactor: look.metalness, roughnessFactor: look.roughness },
        ...(look.opacity < 1 ? { alphaMode: "BLEND" } : {}),
      }) - 1);
      return {
        attributes: {
          POSITION: store(Int16Array.from(position), { byteStride: 8, target: 34962 }, { componentType: 5122, normalized: true, count: table.size, type: "VEC3", min: range(Math.min), max: range(Math.max) }),
          NORMAL: store(Int8Array.from(normal), { byteStride: 4, target: 34962 }, { componentType: 5120, normalized: true, count: table.size, type: "VEC3" }),
        },
        indices: store(table.size > 65535 ? Uint32Array.from(indices) : Uint16Array.from(indices), { target: 34963 }, { componentType: table.size > 65535 ? 5125 : 5123, count: indices.length, type: "SCALAR" }),
        material: looks.get(key),
      };
    });
    json.meshes.push({ name: node, primitives });
    json.scenes[0].nodes.push(json.nodes.push({ name: node, mesh: json.meshes.length - 1, scale: [size / 1000, size / 1000, size / 1000] }) - 1);
  }
  json.buffers.push({ byteLength: length });
  const text = Buffer.from(JSON.stringify(json)), body = Buffer.concat(chunks), padded = Buffer.concat([text, Buffer.alloc(-text.length & 3, " ")]);
  const words = (...values) => { const out = Buffer.alloc(4 * values.length); values.forEach((v, i) => out.writeUInt32LE(v, 4 * i)); return out; };
  return Buffer.concat([words(0x46546c67, 2, 12 + 8 + padded.length + 8 + body.length), words(padded.length, 0x4e4f534a), padded, words(body.length, 0x004e4942), body]);
}

await MeshoptSimplifier.ready;
const groups = [];
let before = 0;
for (const entry of entries.values()) for (const piece of pieces(entry)) {
  if (!piece.faces.length) continue;
  before += piece.faces.length;
  const node = piece.look.opacity < 1 ? "glass" : nodeOf(nameOf(entry)), key = JSON.stringify(piece.look), mesh = simplified(piece);
  let group = groups.find((other) => other.node === node && other.key === key);
  if (!group) groups.push(group = { node, key, look: piece.look, points: [], normals: [], faces: [] });
  const offset = group.points.length;
  for (const p of mesh.points) group.points.push(p);
  for (const n of mesh.normals) group.normals.push(n);
  for (const face of mesh.faces) group.faces.push(face.map((i) => i + offset));
}
const all = groups.flatMap(({ points }) => points), bound = (pick, k) => all.reduce((a, p) => pick(a, p[k]), all[0][k]);
const low = [0, 1, 2].map((k) => bound(Math.min, k)), high = [0, 1, 2].map((k) => bound(Math.max, k)), center = low.map((v, k) => (v + high[k]) / 2);
for (const group of groups) group.points = group.points.map((p) => sub(p, center));
const size = Math.max(...high.map((v, k) => v - low[k])) / 2;
const simple = groups.reduce((sum, { faces }) => sum + faces.length, 0);
markSeen(groups, Math.hypot(...high.map((v, k) => v - low[k])) / 2 + 1);
for (const group of groups) group.faces = group.faces.filter((_, i) => group.seen[i]);
const shown = groups.filter(({ faces }) => faces.length), file = encode(shown, [0, 0, 0], size);
writeFileSync(output, file);
for (const { node, look, faces } of shown) console.log(node.padEnd(9), look.color, String(faces.length).padStart(7));
console.log(`${before} triangles, ${simple} simplified, ${shown.reduce((sum, { faces }) => sum + faces.length, 0)} seen; ${(file.length / 1e6).toFixed(2)} MB`);
