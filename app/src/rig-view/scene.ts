// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The rig in three.js, drawn only when something changed. The model (assets/rig-model) is in metres,
// +Y up and +Z where the cameras look, with one node for each part that can be found.

import {
  BackSide, Box3, Color, DirectionalLight, Group, Mesh, MeshBasicMaterial, MeshStandardMaterial, NeutralToneMapping, PerspectiveCamera,
  PlaneGeometry, PMREMGenerator, Raycaster, Scene, ShadowMaterial, Sphere, Vector2, Vector3, PCFSoftShadowMap, WebGLRenderer,
  type Object3D,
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
const RIM = { found: 0.45, hot: 1.5 };
const GHOST = { color: 0x8a8f96, fill: 0.1, hot: 0.22, line: 0.55, width: 1.2 };

/** Meshes of the model and what is drawn in their place while they are missing. */
type Shape = { meshes: Mesh[]; ghost: { meshes: Mesh[]; fill: MeshBasicMaterial; line: MeshBasicMaterial } };
type Part = Shape & { rim: { value: number }; anchor: Vector3; found: Found };

/** Adds a fresnel edge in `tone` to a material; `rim` is shared by a part's materials. */
function withRim(material: MeshStandardMaterial, rim: { value: number }, tone: Color): MeshStandardMaterial {
  const own = material.clone();
  own.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, { rim, tone: { value: tone } });
    shader.fragmentShader = "uniform float rim;\nuniform vec3 tone;\n" + shader.fragmentShader.replace("#include <emissivemap_fragment>",
      "#include <emissivemap_fragment>\ntotalEmissiveRadiance += tone * rim * (0.015 + pow(1.0 - saturate(dot(normal, normalize(vViewPosition))), 3.0));");
  };
  own.customProgramCacheKey = () => "rim";
  return own;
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
 *  tinted, and the outline is the back faces moved out past it. Every ghost's depth comes before any tint. */
function makeGhost(solid: readonly Mesh[], view: { value: Vector2 }): Shape["ghost"] {
  const look = { color: GHOST.color, transparent: true, depthWrite: false };
  const depth = new MeshBasicMaterial({ transparent: true, colorWrite: false });
  const fill = new MeshBasicMaterial({ ...look, opacity: GHOST.fill }), line = new MeshBasicMaterial({ ...look, opacity: GHOST.line, side: BackSide });
  line.onBeforeCompile = (shader) => {
    shader.uniforms.view = view;
    shader.vertexShader = "uniform vec2 view;\n" + shader.vertexShader.replace("#include <project_vertex>",
      `#include <project_vertex>
      vec2 out2d = (projectionMatrix * vec4(normalMatrix * normal, 0.0)).xy * view;
      gl_Position.xy += out2d / max(length(out2d), 1e-6) * ${(2 * GHOST.width).toFixed(2)} / view * gl_Position.w;`);
  };
  const meshes = solid.flatMap((mesh) => [depth, fill, line].map((material, order) => {
    const copy = new Mesh(mesh.geometry, material);
    copy.renderOrder = 1 + order;
    copy.visible = false;
    mesh.add(copy);
    return copy;
  }));
  return { meshes, fill, line };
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
  const renderer = new WebGLRenderer({ canvas, alpha: true, antialias: true });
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
    return { node, meshes, ghost: makeGhost(meshes, view) };
  }
  const body = shapeOf("body");
  const parts = Object.fromEntries(PARTS.map((id) => {
    const { node, meshes, ghost } = shapeOf(NODES[id]), rim = { value: 0 }, tone = new Color(id === "controller" ? accent : THEME[id]);
    const part: Part = {
      meshes, ghost, rim, found: null,
      anchor: new Box3().setFromObject(node).getCenter(new Vector3()),
    };
    for (const mesh of meshes) {
      const material = mesh.material = withRim(mesh.material as MeshStandardMaterial, rim, tone);
      if (id === "controller") material.color.multiplyScalar(0.55); // white takes no colour
    }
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
    part.rim.value = id === hot ? RIM.hot : part.found ? RIM.found : 0;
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
