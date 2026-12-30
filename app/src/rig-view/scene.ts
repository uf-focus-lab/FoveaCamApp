// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The rig in three.js, drawn only when something changed. The model (assets/rig-model) is in metres,
// +Y up and +Z where the cameras look, with one node for each part that can be found.

import {
  Box3, Color, DirectionalLight, Group, Mesh, MeshStandardMaterial, NeutralToneMapping, PerspectiveCamera,
  PlaneGeometry, PMREMGenerator, Raycaster, Scene, ShadowMaterial, Sphere, Vector2, Vector3, PCFSoftShadowMap, WebGLRenderer,
  type Object3D,
} from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { THEME } from "@lib/camera-config";
import { PARTS, type Found, type PartId } from "@lib/rig-cards";
import type { Point } from "./leader";

export const NODES: Record<PartId, string> = { L: "left", C: "centre", R: "right", controller: "backpack" };

/** From the front, on the rig's left: the parts then stand under their cards. */
const VIEW = new Vector3(0.52, 0.5, 0.78).normalize();
const FOV = 24;
/** Nearest and farthest, in the distance at which the whole rig fits. */
const ZOOM = [0.35, 1.6] as const;
const RIM = { found: 0.45, hot: 1.5 };
const GHOST = { color: 0x8a8f96, opacity: 0.16, hot: 0.36 };

type Part = { meshes: Mesh[]; solid: MeshStandardMaterial[]; ghost: MeshStandardMaterial; rim: { value: number }; anchor: Vector3; found: Found };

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

async function parseModel(url: string): Promise<Group> {
  const bytes = Uint8Array.from(atob(url.slice(url.indexOf(",") + 1)), (c) => c.charCodeAt(0));
  return (await new GLTFLoader().parseAsync(bytes.buffer, "")).scene;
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
  const box = new Box3().setFromObject(rig), { center, radius } = box.getBoundingSphere(new Sphere());

  // Turned and looked at a little below its middle: what is nearest the camera hangs low.
  center.y -= 0.12 * radius;
  const accent = getComputedStyle(canvas).getPropertyValue("--accent-bright").trim();
  const parts = Object.fromEntries(PARTS.map((id) => {
    const node = rig.getObjectByName(NODES[id]);
    if (!node) throw new Error(`The rig model has no ${NODES[id]}`);
    const meshes: Mesh[] = [], rim = { value: 0 }, tone = new Color(id === "controller" ? accent : THEME[id]);
    node.traverse((child: Object3D) => { if (child instanceof Mesh) meshes.push(child); });
    const part: Part = {
      meshes, rim, found: null,
      solid: meshes.map(({ material }) => withRim(material as MeshStandardMaterial, rim, tone)),
      ghost: new MeshStandardMaterial({ color: GHOST.color, roughness: 1, transparent: true, opacity: GHOST.opacity, depthWrite: false }),
      anchor: new Box3().setFromObject(node).getCenter(new Vector3()),
    };
    meshes.forEach((mesh, i) => { mesh.material = part.solid[i]!; });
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
  rig.traverse((child) => { child.castShadow = child instanceof Mesh; });
  scene.add(lamp, lamp.target, edge, edge.target, floor);
  renderer.shadowMap.autoUpdate = false;
  renderer.shadowMap.needsUpdate = true;

  const camera = new PerspectiveCamera(FOV);
  const controls = new OrbitControls(camera, canvas);
  controls.enablePan = false;
  controls.target.copy(center);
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
    const part = parts[id], missing = part.found === false;
    part.meshes.forEach((mesh, i) => { mesh.material = missing ? part.ghost : part.solid[i]!; });
    part.ghost.opacity = id === hot ? GHOST.hot : GHOST.opacity;
    part.rim.value = id === hot ? RIM.hot : part.found ? RIM.found : 0;
  }

  /** The distance at which the whole rig fits a view of this shape. */
  const fitting = () => radius / Math.sin(Math.min(1, camera.aspect) * camera.fov / 2 * Math.PI / 180);
  const ray = new Raycaster(), pointer = new Vector2();

  await renderer.compileAsync(scene, camera);

  return {
    setFound(found: Record<PartId, Found>): void {
      for (const id of PARTS) { parts[id].found = found[id]; show(id); }
      redraw();
    },
    setHot(next: PartId | null): void {
      if (next === hot) return;
      hot = next;
      PARTS.forEach(show);
      redraw();
    },
    /** Keeps the direction and the zoom. */
    resize(nextWidth: number, nextHeight: number): void {
      if (!nextWidth || !nextHeight) return;
      width = nextWidth, height = nextHeight;
      renderer.setSize(width, height, false);
      camera.aspect = width / height;
      const next = fitting();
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
    /** The part under a point of the view; the housing does not hide one. */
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
