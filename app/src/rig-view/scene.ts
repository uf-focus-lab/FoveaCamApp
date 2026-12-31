// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The rig in three.js, drawn only when something changed. The model (assets/rig-model) is in metres,
// +Y up and +Z where the cameras look, with one node for each part that can be found.

import {
  BackSide, Box3, BufferAttribute, Color, DirectionalLight, Group, Mesh, MeshBasicMaterial, NeutralToneMapping, NotEqualStencilFunc, PerspectiveCamera,
  PlaneGeometry, PMREMGenerator, Raycaster, ReplaceStencilOp, Scene, ShadowMaterial, Sphere, Vector2, Vector3, PCFSoftShadowMap, WebGLRenderer,
  type Material, type MeshBasicMaterialParameters, type Object3D,
} from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { THEME } from "@lib/camera-config";
import { PARTS, type Found, type PartId } from "@lib/rig-cards";
import type { Point, Rect } from "./leader";

export const NODES: Record<PartId, string> = { L: "left", C: "centre", R: "right", controller: "backpack" };

/** From the front, on the rig's left: the parts then stand under their cards, and no farther round than TURN. */
const VIEW = new Vector3(0.52, 0.5, 0.78).normalize();
const FOV = 24, TURN = 45 * Math.PI / 180, TILT = [35 * Math.PI / 180, 80 * Math.PI / 180] as const;
/** Pixels kept free around the rig in its part of the view. */
const MARGIN = 8;
/** Nearest and farthest, in the distance at which the whole rig fits. */
const ZOOM = [0.35, 1.6] as const;
/** A layer nothing is drawn from; its meshes can still be picked. */
const HIDDEN = 1;
/** Pixels of the line around a found part and of the glow outside it, and the glow's strength. */
const EDGE = { found: { line: 1.5, glow: 5, opacity: 0.25 }, hot: { line: 2.5, glow: 6, opacity: 0.6 } };
const GHOST = { color: 0x8a8f96, fill: 0.1, hot: 0.22, line: 0.55, width: 1.2 };
/** Edges come before the ghosts, whose depth would hide what is seen through them. */
const ORDER = { edge: 1, ghost: 3 };

type Size = { value: Vector2 };
/** Meshes of the model and what is drawn in their place while they are missing. */
type Shape = { meshes: Mesh[]; ghost: { meshes: Mesh[]; fill: MeshBasicMaterial; line: MeshBasicMaterial } };
type Part = Shape & { edge: ReturnType<typeof makeEdge>; anchor: Vector3; found: Found };

/** Back faces moved out by `width` pixels of a view of size `view`: what shows is an outline. */
function outline(look: MeshBasicMaterialParameters, width: { value: number }, view: Size): MeshBasicMaterial {
  const material = new MeshBasicMaterial({ ...look, transparent: true, depthWrite: false, side: BackSide });
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, { view, width });
    shader.vertexShader = "uniform vec2 view;\nuniform float width;\nattribute vec3 outward;\n" + shader.vertexShader.replace("#include <project_vertex>",
      `#include <project_vertex>
      vec2 out2d = (projectionMatrix * vec4(normalMatrix * outward, 0.0)).xy * view;
      gl_Position.xy += out2d / max(length(out2d), 1e-6) * 2.0 * width / view * gl_Position.w;`);
  };
  return material;
}

/** Gives each vertex the mean normal of all that share its place, so that an outline has no gap at a corner. */
function addOutward(meshes: readonly Mesh[]): void {
  const at = new Vector3(), sums = new Map<string, Vector3>();
  const each = (use: (key: string, mesh: Mesh, i: number) => void) => {
    for (const mesh of meshes) for (let i = 0; i < mesh.geometry.attributes.position.count; i++)
      use(at.fromBufferAttribute(mesh.geometry.attributes.position, i).toArray().map((x) => x.toFixed(5)).join(), mesh, i);
  };
  each((key, mesh, i) => {
    if (!sums.has(key)) sums.set(key, new Vector3());
    sums.get(key)!.add(at.fromBufferAttribute(mesh.geometry.attributes.normal, i));
  });
  for (const { geometry } of meshes) geometry.setAttribute("outward", new BufferAttribute(new Float32Array(geometry.attributes.position.count * 3), 3));
  each((key, mesh, i) => { mesh.geometry.attributes.outward.setXYZ(i, ...sums.get(key)!.normalize().toArray()); });
}

/** Draws the geometry of `solid` again in each of `materials`, one after the other, once made visible. */
function drawnOver(solid: readonly Mesh[], materials: readonly Material[], order: number): Mesh[] {
  return solid.flatMap((mesh) => materials.map((material, i) => {
    const copy = new Mesh(mesh.geometry, material);
    copy.renderOrder = order + i;
    copy.visible = false;
    mesh.add(copy);
    return copy;
  }));
}

/** Light around a part, never on it: what the part covers is marked `ref` in the stencil, and left out. */
function makeEdge(solid: readonly Mesh[], color: Color, ref: number, view: Size) {
  const mark = { stencilWrite: true, stencilRef: ref, stencilZPass: ReplaceStencilOp };
  for (const mesh of solid) mesh.material = Object.assign((mesh.material as Material).clone(), mark);
  const line = { value: 0 }, width = { value: 0 }, look = { ...mark, color, toneMapped: false, stencilFunc: NotEqualStencilFunc };
  const glow = outline(look, width, view);
  return { meshes: drawnOver(solid, [outline(look, line, view), glow], ORDER.edge), line, width, glow };
}

/** Every vertex as seen along VIEW: right, up, and towards the eye, from `center`. */
function viewPoints(rig: Group, center: Vector3): Float32Array {
  const right = new Vector3(0, 1, 0).cross(VIEW).normalize(), up = VIEW.clone().cross(right), at = new Vector3(), points: number[] = [];
  rig.updateMatrixWorld();
  rig.traverse((child) => {
    if (!(child instanceof Mesh)) return;
    const { position } = child.geometry.attributes;
    for (let i = 0; i < position.count; i++) {
      at.fromBufferAttribute(position, i).applyMatrix4(child.matrixWorld).sub(center);
      points.push(at.dot(right), at.dot(up), at.dot(VIEW));
    }
  });
  return Float32Array.from(points);
}

async function parseModel(url: string): Promise<Group> {
  const bytes = Uint8Array.from(atob(url.slice(url.indexOf(",") + 1)), (c) => c.charCodeAt(0));
  return (await new GLTFLoader().parseAsync(bytes.buffer, "")).scene;
}

/** One flat shape with an outline: its depth is laid down first, so that only the nearest surface is
 *  tinted. Every ghost's depth comes before any tint. */
function makeGhost(solid: readonly Mesh[], view: Size): Shape["ghost"] {
  const { color } = GHOST, depth = new MeshBasicMaterial({ transparent: true, colorWrite: false });
  const fill = new MeshBasicMaterial({ color, transparent: true, depthWrite: false, opacity: GHOST.fill });
  const line = outline({ color, opacity: GHOST.line }, { value: GHOST.width }, view);
  return { meshes: drawnOver(solid, [depth, fill, line], ORDER.ghost), fill, line };
}

function showGhost({ meshes, ghost }: Shape, missing: boolean): void {
  for (const mesh of meshes) mesh.layers.set(missing ? HIDDEN : 0);
  for (const mesh of ghost.meshes) mesh.visible = missing;
}

export type RigScene = Awaited<ReturnType<typeof createRigScene>>;

/** `model` is a data URL. Rejects where there is no WebGL. `drawn` gets each part's place in the view after every frame. */
export async function createRigScene(canvas: HTMLCanvasElement, model: string, on: { drawn(anchors: Record<PartId, Point>): void; lost(): void }) {
  const loading = parseModel(model);
  loading.catch(() => {});
  const renderer = new WebGLRenderer({ canvas, alpha: true, antialias: true, stencil: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.toneMapping = NeutralToneMapping;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = PCFSoftShadowMap;
  canvas.addEventListener("webglcontextlost", on.lost);

  const scene = new Scene();
  const studio = new PMREMGenerator(renderer);
  scene.environment = studio.fromScene(new RoomEnvironment(), 0.04).texture;
  studio.dispose();
  scene.environmentIntensity = 0.55;
  const rig = await loading;
  scene.add(rig);
  rig.traverse((child) => { child.castShadow = child instanceof Mesh; }); // before the ghosts, which cast none
  const box = new Box3().setFromObject(rig), { center, radius } = box.getBoundingSphere(new Sphere());
  const points = viewPoints(rig, center), view = { value: new Vector2(1, 1) };
  const accent = getComputedStyle(canvas).getPropertyValue("--accent-bright").trim();
  function shapeOf(name: string): Shape & { node: Object3D } {
    const node = rig.getObjectByName(name), meshes: Mesh[] = [];
    if (!node) throw new Error(`The rig model has no ${name}`);
    node.traverse((child) => { if (child instanceof Mesh) meshes.push(child); });
    addOutward(meshes);
    return { node, meshes, ghost: makeGhost(meshes, view) };
  }
  const body = shapeOf("body");
  const parts = Object.fromEntries(PARTS.map((id, i) => {
    const { node, meshes, ghost } = shapeOf(NODES[id]), tone = new Color(id === "controller" ? accent : THEME[id]);
    const part: Part = {
      meshes, ghost, found: null, edge: makeEdge(meshes, tone, i + 1, view),
      anchor: new Box3().setFromObject(node).getCenter(new Vector3()),
    };
    return [id, part];
  })) as Record<PartId, Part>;

  // A lamp straight above for the shadow under the rig, and an edge light from behind.
  const lamp = new DirectionalLight(0xffffff, 1.2), edge = new DirectionalLight(0xffffff, 2.2);
  lamp.position.set(center.x, box.max.y + radius, center.z);
  lamp.target.position.copy(center);
  lamp.castShadow = true;
  lamp.shadow.mapSize.set(128, 128); // coarse, so that its filter makes a soft edge
  Object.assign(lamp.shadow.camera, { left: -1.4 * radius, right: 1.4 * radius, top: 1.4 * radius, bottom: -1.4 * radius, near: 0.1 * radius, far: 4 * radius });
  edge.position.copy(center).add(new Vector3(-0.6, 0.9, -1).multiplyScalar(radius));
  edge.target.position.copy(center);
  const floor = new Mesh(new PlaneGeometry(6 * radius, 6 * radius), new ShadowMaterial({ opacity: 0.5 }));
  floor.rotation.x = -Math.PI / 2;
  floor.position.set(center.x, box.min.y - 0.08 * radius, center.z);
  floor.receiveShadow = true;
  scene.add(lamp, lamp.target, edge, edge.target, floor);
  renderer.shadowMap.autoUpdate = false;
  renderer.shadowMap.needsUpdate = true;

  const camera = new PerspectiveCamera(FOV);
  const controls = new OrbitControls(camera, canvas);
  controls.enablePan = false;
  controls.target.copy(center);
  const front = Math.atan2(VIEW.x, VIEW.z);
  [controls.minAzimuthAngle, controls.maxAzimuthAngle] = [front - TURN, front + TURN];
  [controls.minPolarAngle, controls.maxPolarAngle] = TILT;
  let width = 0, height = 0, fit = 0, frame = 0, hot: PartId | null = null;

  function draw(): void {
    frame = 0;
    if (!width || !height) return;
    renderer.render(scene, camera);
    const at = new Vector3();
    on.drawn(Object.fromEntries(PARTS.map((id) => {
      at.copy(parts[id].anchor).project(camera);
      return [id, { x: (at.x + 1) / 2 * width, y: (1 - at.y) / 2 * height }];
    })) as Record<PartId, Point>);
  }
  const redraw = () => { frame ||= requestAnimationFrame(draw); };
  controls.addEventListener("change", redraw);

  function show(id: PartId): void {
    const part = parts[id];
    showGhost(part, part.found === false);
    part.ghost.fill.opacity = id === hot ? GHOST.hot : GHOST.fill;
    part.ghost.line.opacity = id === hot ? 1 : GHOST.line;
    const { line, glow, opacity } = id === hot ? EDGE.hot : EDGE.found;
    for (const mesh of part.edge.meshes) mesh.visible = part.found === true || (id === hot && part.found === null);
    [part.edge.line.value, part.edge.width.value, part.edge.glow.opacity] = [line, line + glow, opacity];
  }

  /** The distance at which the rig fills the free part of the view from the front, and, in pixels, how far
   *  the middle of its picture then is from the middle of the view. */
  function fitting(free: Rect): { distance: number; x: number; y: number } {
    const scale = height / 2 / Math.tan(camera.fov / 2 * Math.PI / 180);
    let distance = radius / Math.sin(camera.fov / 2 * Math.PI / 180), x = 0, y = 0;
    for (let round = 0; round < 6; round++) {
      let [left, right, low, high] = [Infinity, -Infinity, Infinity, -Infinity];
      for (let i = 0; i < points.length; i += 3) {
        const near = scale / (distance - points[i + 2]!), px = points[i]! * near, py = points[i + 1]! * near;
        left = Math.min(left, px), right = Math.max(right, px), low = Math.min(low, py), high = Math.max(high, py);
      }
      [x, y] = [(left + right) / 2, -(low + high) / 2];
      distance *= Math.max((right - left) / (free.width - 2 * MARGIN), (high - low) / (free.height - 2 * MARGIN));
    }
    return { distance, x, y };
  }

  const ray = new Raycaster(), pointer = new Vector2();
  ray.layers.enable(HIDDEN);

  await renderer.compileAsync(scene, camera);

  return {
    setFound(found: Record<PartId, Found>): void {
      for (const id of PARTS) { parts[id].found = found[id]; show(id); }
      showGhost(body, PARTS.every((id) => found[id] === false)); // it has no signal of its own
      renderer.shadowMap.needsUpdate = true;
      redraw();
    },
    setHot(next: PartId | null): void {
      if (next === hot) return;
      hot = next;
      PARTS.forEach(show);
      redraw();
    },
    /** `free`: where in the view the rig goes. Keeps the direction and the zoom. */
    resize(nextWidth: number, nextHeight: number, free: Rect): void {
      if (free.width <= 2 * MARGIN || free.height <= 2 * MARGIN) return;
      width = nextWidth, height = nextHeight;
      renderer.setSize(width, height, false);
      camera.aspect = width / height;
      view.value.set(width, height);
      const { distance: next, x, y } = fitting(free);
      camera.setViewOffset(width, height, x + width / 2 - free.x - free.width / 2, y + height / 2 - free.y - free.height / 2, width, height);
      if (fit) camera.position.sub(center).multiplyScalar(next / fit).add(center);
      else camera.position.copy(center).addScaledVector(VIEW, next);
      fit = next;
      [controls.minDistance, controls.maxDistance] = [ZOOM[0] * fit, ZOOM[1] * fit];
      [camera.near, camera.far] = [0.05 * fit, 4 * fit];
      camera.updateProjectionMatrix();
      controls.update();
      redraw();
    },
    reset(): void {
      camera.position.copy(center).addScaledVector(VIEW, fit);
      controls.update();
      redraw();
    },
    /** The part under a point of the view; the body does not hide one. */
    pick({ x, y }: Point): PartId | null {
      ray.setFromCamera(pointer.set(x / width * 2 - 1, 1 - y / height * 2), camera);
      const hit = ray.intersectObjects(PARTS.flatMap((id) => parts[id].meshes), false)[0]?.object;
      return PARTS.find((id) => parts[id].meshes.includes(hit as Mesh)) ?? null;
    },
    dispose(): void {
      cancelAnimationFrame(frame);
      canvas.removeEventListener("webglcontextlost", on.lost);
      controls.dispose();
      renderer.dispose();
    },
  };
}
