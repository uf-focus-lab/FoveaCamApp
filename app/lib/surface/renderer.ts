// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The two ways a surface worker turns pictures into a view's bitmap: WebGL2, and
// the CPU stages for a window without it.
// spec: docs/spec/orchestration/frame-surface.md#renderers

import { ANAGLYPH_CHANNELS } from "../../../docs/schema/anaglyph.js";
import { colormapTable, type Colormap } from "./colormaps.js";
import { extentOf, gainOf, renderStages, samplesPerAxis, unitsOf, type Picture, type PictureFormat, type Stages } from "./stages.js";

/** A picture's place in a renderer. */
export type Slot = object;

export interface Renderer {
  readonly name: "webgl2" | "2d";
  /** Puts new pixels in `slot`; the pixels stay the caller's. */
  upload(slot: Slot, picture: Picture): void;
  release(slot: Slot): void;
  /** One view, or null while the context is lost. */
  draw(a: Slot, b: Slot | null, stages: Stages, width: number, height: number): ImageBitmap | null;
}

export function create2dRenderer(): Renderer {
  const pictures = new Map<Slot, Picture>();
  const canvas = new OffscreenCanvas(1, 1);
  const context = canvas.getContext("2d")!;
  return {
    name: "2d",
    upload: (slot, picture) => void pictures.set(slot, picture),
    release: (slot) => void pictures.delete(slot),
    draw(a, b, stages, width, height) {
      const picture = pictures.get(a);
      if (!picture) return null;
      canvas.width = width;
      canvas.height = height;
      const pixels = renderStages(picture, (b && pictures.get(b)) ?? null, stages, width, height);
      context.putImageData(new ImageData(pixels, width, height), 0, 0);
      return canvas.transferToImageBitmap();
    },
  };
}

const VERTEX = `#version 300 es
void main() { gl_Position = vec4(vec2(gl_VertexID & 1, gl_VertexID >> 1) * 4.0 - 1.0, 0, 1); }`;

const FRAGMENT = `#version 300 es
precision highp float;
precision highp int;
uniform highp sampler2D uA, uB, uLut;
uniform ivec2 uSizeA, uSizeB;
uniform bvec2 uGray;
uniform vec4 uCrop;
uniform vec2 uOut;
uniform int uMix, uChannel, uFilter;
uniform ivec3 uEyes;
uniform ivec2 uSamples;
uniform vec2 uRange;
uniform bool uLimits, uMapped, uInvert;
uniform float uUnit, uGain, uBlack, uGamma;
out vec4 color;

vec4 texelOf(highp sampler2D picture, ivec2 size, bool gray, ivec2 p) {
  if (any(lessThan(p, ivec2(0))) || any(greaterThanEqual(p, size))) return vec4(0, 0, 0, 1);
  vec4 c = texelFetch(picture, p, 0);
  return gray ? vec4(c.rrr, 1) : c;
}
vec4 left(ivec2 p) { return texelOf(uA, uSizeA, uGray.x, p); }
vec4 right(ivec2 p) { return texelOf(uB, uSizeB, uGray.y, p); }
vec4 mixed(ivec2 p) {
  if (uMix == 0) return left(p);
  if (uMix == 3) return p.x < uSizeA.x ? left(p) : right(p - ivec2(uSizeA.x, 0));
  vec4 a = left(p), b = right(p);
  if (uMix == 2) return vec4(abs(a.rgb - b.rgb), 1);
  vec4 c = vec4(0, 0, 0, 1);
  for (int i = 0; i < 3; i++) c[i] = uEyes[i] == 0 ? a[i] : uEyes[i] == 1 ? b[i] : 0.0;
  return c;
}
vec4 staged(ivec2 p) {
  ivec2 first = ivec2(uCrop.xy);
  vec4 c = mixed(clamp(p, first, max(first, first + ivec2(uCrop.zw) - 1)));
  if (uChannel >= 0) c.rgb = vec3(c[uChannel]);
  if (uLimits) c.rgb = clamp((c.rgb * uUnit - uRange.x) / (uRange.y - uRange.x), 0.0, 1.0);
  c.rgb = clamp((c.rgb - uBlack) * uGain + uBlack, 0.0, 1.0);
  if (uGamma != 1.0) c.rgb = pow(c.rgb, vec3(1.0 / uGamma));
  if (uMapped) c.rgb = texelFetch(uLut, ivec2(int(floor(c.r * 255.0 + 0.5)), 0), 0).rgb;
  if (uInvert) c.rgb = 1.0 - c.rgb;
  return c;
}
void main() {
  vec2 scale = uCrop.zw / uOut;
  vec2 at = vec2(gl_FragCoord.x - 0.5, uOut.y - gl_FragCoord.y - 0.5);
  vec4 c = vec4(0);
  if (uFilter == 1 && scale.x <= 1.0 && scale.y <= 1.0) {
    vec2 p = uCrop.xy + (at + 0.5) * scale - 0.5;
    ivec2 q = ivec2(floor(p));
    vec2 f = p - floor(p);
    c = mix(mix(staged(q), staged(q + ivec2(1, 0)), f.x), mix(staged(q + ivec2(0, 1)), staged(q + 1), f.x), f.y);
  } else {
    for (int v = 0; v < uSamples.y; v++)
      for (int u = 0; u < uSamples.x; u++)
        c += staged(ivec2(floor(uCrop.xy + (at + (vec2(u, v) + 0.5) / vec2(uSamples)) * scale)));
    c /= float(uSamples.x * uSamples.y);
  }
  color = vec4(c.rgb * c.a, c.a);
}`;

const MIX = { anaglyph: 1, difference: 2, beside: 3 } as const;
const EYE = { left: 0, right: 1 } as const;

/** Null where the window has no WebGL2. `restored` runs when a lost context is
 *  back and every picture must be uploaded again. */
export function createGlRenderer(events: { lost(): void; restored(): void }): Renderer | null {
  const canvas = new OffscreenCanvas(1, 1);
  const context = canvas.getContext("webgl2", { antialias: false, depth: false, powerPreference: "high-performance" });
  if (!context) return null;
  const gl = context;
  type Texture = { texture: WebGLTexture; width: number; height: number; format: PictureFormat };
  const textures = new Map<Slot, Texture>();
  let maps = new Map<Colormap, WebGLTexture>();
  let at: Record<string, WebGLUniformLocation | null> = {};

  const FORMAT: Record<PictureFormat, [internal: number, format: number, type: number]> = {
    rgba8: [gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE],
    rgb8: [gl.RGB8, gl.RGB, gl.UNSIGNED_BYTE],
    gray8: [gl.R8, gl.RED, gl.UNSIGNED_BYTE],
    f32: [gl.R32F, gl.RED, gl.FLOAT],
  };

  function compile(): void {
    const program = gl.createProgram();
    for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]] as const) {
      const shader = gl.createShader(type)!;
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS) && !gl.isContextLost()) throw new Error(gl.getShaderInfoLog(shader) ?? "shader");
      gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS) && !gl.isContextLost()) throw new Error(gl.getProgramInfoLog(program) ?? "program");
    gl.useProgram(program);
    at = Object.fromEntries([...FRAGMENT.matchAll(/uniform (?:highp )?\w+ ([^;]+);/g)]
      .flatMap(([, names]) => names!.split(",").map((name) => [name.trim(), gl.getUniformLocation(program, name.trim())])));
    gl.uniform1i(at.uA!, 0);
    gl.uniform1i(at.uB!, 1);
    gl.uniform1i(at.uLut!, 2);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  }

  function allocate(format: PictureFormat, width: number, height: number): WebGLTexture {
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texStorage2D(gl.TEXTURE_2D, 1, FORMAT[format][0], width, height);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    return texture;
  }

  function fill(format: PictureFormat, width: number, height: number, data: ArrayBufferView): void {
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, FORMAT[format][1], FORMAT[format][2], data);
  }

  function mapTexture(name: Colormap): WebGLTexture {
    let texture = maps.get(name);
    if (!texture) {
      maps.set(name, (texture = allocate("rgba8", 256, 1)));
      fill("rgba8", 256, 1, colormapTable(name));
    }
    return texture;
  }

  canvas.addEventListener("webglcontextlost", (event) => {
    event.preventDefault();
    textures.clear();
    maps = new Map();
    events.lost();
  });
  canvas.addEventListener("webglcontextrestored", () => {
    compile();
    events.restored();
  });
  compile();

  return {
    name: "webgl2",
    upload(slot, { data, width, height, format }) {
      if (gl.isContextLost()) return;
      gl.activeTexture(gl.TEXTURE0);
      let entry = textures.get(slot);
      if (entry && (entry.width !== width || entry.height !== height || entry.format !== format)) {
        gl.deleteTexture(entry.texture);
        entry = undefined;
      }
      if (entry) gl.bindTexture(gl.TEXTURE_2D, entry.texture);
      else textures.set(slot, { texture: allocate(format, width, height), width, height, format });
      fill(format, width, height, data instanceof Uint8ClampedArray ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : data);
    },
    release(slot) {
      const entry = textures.get(slot);
      if (entry) gl.deleteTexture(entry.texture);
      textures.delete(slot);
    },
    draw(slotA, slotB, stages, width, height) {
      const a = textures.get(slotA);
      if (!a || gl.isContextLost()) return null;
      const b = (slotB && textures.get(slotB)) ?? null;
      const mix = b ? stages.mix : undefined;
      const lut = stages.colormap && mapTexture(stages.colormap);
      const crop = stages.crop ?? extentOf(a, b, stages);
      const { range, filter = "linear" } = stages;
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
      gl.viewport(0, 0, width, height);
      for (const [unit, texture] of [a.texture, b?.texture ?? a.texture, lut ?? a.texture].entries()) {
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, texture);
      }
      const gray = (t: Texture | null) => (t?.format === "gray8" || t?.format === "f32" ? 1 : 0);
      gl.uniform2i(at.uSizeA!, a.width, a.height);
      gl.uniform2i(at.uSizeB!, b?.width ?? 0, b?.height ?? 0);
      gl.uniform2i(at.uGray!, gray(a), gray(b));
      gl.uniform4f(at.uCrop!, crop.x, crop.y, crop.width, crop.height);
      gl.uniform2f(at.uOut!, width, height);
      gl.uniform1i(at.uMix!, mix ? MIX[mix.mode] : 0);
      if (mix?.mode === "anaglyph") {
        const eyes = ANAGLYPH_CHANNELS[mix.style];
        const of = (eye: "left" | "right" | null) => (eye ? EYE[eye] : -1);
        gl.uniform3i(at.uEyes!, of(eyes.r), of(eyes.g), of(eyes.b));
      }
      gl.uniform1i(at.uChannel!, stages.channel ?? -1);
      gl.uniform1i(at.uFilter!, filter === "linear" ? 1 : 0);
      const samples = (scale: number) => (filter === "linear" ? samplesPerAxis(scale) : 1);
      gl.uniform2i(at.uSamples!, samples(crop.width / width), samples(crop.height / height));
      gl.uniform1i(at.uLimits!, range ? 1 : 0);
      gl.uniform2f(at.uRange!, range?.min ?? 0, range?.max ?? 1);
      gl.uniform1f(at.uUnit!, unitsOf(a.format));
      gl.uniform1f(at.uGain!, gainOf(stages));
      gl.uniform1f(at.uBlack!, stages.black ?? 0);
      gl.uniform1f(at.uGamma!, stages.gamma ?? 1);
      gl.uniform1i(at.uMapped!, lut ? 1 : 0);
      gl.uniform1i(at.uInvert!, stages.invert ? 1 : 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      return canvas.transferToImageBitmap();
    },
  };
}
