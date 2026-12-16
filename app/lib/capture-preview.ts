import type { FramePayload, Serializable } from "./orchestrator/protocol";
import type { PaneSource } from "./projection/descriptor";

export type PreviewCaptureFrames = Record<
  "left" | "center" | "right",
  (FramePayload & { source?: PaneSource }) | null
>;

/** MirrorLink's selected flip/rectify/convert pipes all display RGBA8/U8. */
export type PreviewCaptureFrame = {
  data: ArrayBuffer;
  shape: number[];
  channels: number;
  dtype: "U8";
  pixelFormat: "RGBA8";
  meta: Serializable;
};

/** Pixel codes at the encoder input, which can differ from the sensor depth. */
export function pngSampleEncoding(pixels: Uint8Array | Uint16Array, bitDepth: 8 | 16) {
  const sourceBitDepth = pixels instanceof Uint16Array ? 16 : 8;
  return {
    source_bit_depth: sourceBitDepth,
    png_bit_depth: bitDepth,
    sample_scale: bitDepth === 16 && sourceBitDepth === 8 ? 257 : 1,
  };
}

/** Preserve native nanosecond clocks as decimal strings and typed metadata as
 * explicitly labelled numeric arrays in JSON sidecars. */
export function captureJsonReplacer(_key: string, value: unknown): unknown {
  if(typeof value === "bigint") return value.toString();
  if(ArrayBuffer.isView(value)) return {type:value.constructor.name,values:value instanceof DataView
    ? Array.from(new Uint8Array(value.buffer,value.byteOffset,value.byteLength))
    : Array.from(value as unknown as ArrayLike<number|bigint>)};
  if(value instanceof ArrayBuffer) return {type:"ArrayBuffer",bytes:Array.from(new Uint8Array(value))};
  return value;
}

export type CaptureArtifact = { name: string; content: string };

export type PreviewCapture = {
  artifacts?: CaptureArtifact[];
  /** Snapshot requested the full-bundle PNG encoding. */
  png16?: boolean;
  frames: Record<"left" | "center" | "right", PreviewCaptureFrame>;
};

/** Copy every displayed buffer and its provenance in this synchronous turn.
 * Pipe readers reuse their buffers on the next animation frame. */
export function snapshotPreviewFrame(frame: FramePayload & { source?: PaneSource }): PreviewCaptureFrame {
  if (!frame.data || frame.shape.length !== 2 || frame.channels !== 4 ||
      !frame.shape.every(n => Number.isSafeInteger(n) && n > 0) ||
      frame.data.byteLength !== frame.shape[0] * frame.shape[1] * 4)
    throw new Error("Preview frame not ready");
  return {
    data: frame.data.slice(0),
    shape: [...frame.shape],
    channels: frame.channels,
    dtype: "U8",
    pixelFormat: "RGBA8",
    meta: JSON.parse(JSON.stringify({
      capture: "preview",
      dtype: "U8",
      pixelFormat: "RGBA8",
      shape: frame.shape,
      channels: frame.channels,
      source: frame.source,
      frame: frame.meta,
      shm: frame.shm,
    }, captureJsonReplacer)),
  };
}

export function snapshotPreviewCapture(source: PreviewCaptureFrames): PreviewCapture {
  const frames = {} as PreviewCapture["frames"];
  for (const name of ["left", "center", "right"] as const) {
    const frame = source[name];
    try {
      if (!frame) throw new Error("Preview frame unavailable");
      frames[name] = snapshotPreviewFrame(frame);
    } catch {
      throw new Error(`Preview not ready (${name})`);
    }
  }
  return { frames };
}

/** Embedded in the capture worker and tested directly. Validate/build the new
 * entries before replacing the held capture so a bad preview keeps it intact. */
export function stagePreviewResources<T>(
  store: Map<string, { image?: T; meta?: Serializable; artifact?: string } | { image?: T; meta?: Serializable; artifact?: string }[]>,
  capture: PreviewCapture,
  makeImage: (frame: PreviewCaptureFrame) => T,
): Record<string, Serializable> {
  const entries: Array<[string, { image?: T; meta?: Serializable; artifact?: string }]> = [];
  const manifest: Record<string, Serializable> = {};
  for (const name of ["left", "center", "right"] as const) {
    const frame = capture.frames[name];
    if (!frame || frame.dtype !== "U8" || frame.pixelFormat !== "RGBA8" ||
        frame.channels !== 4 || frame.shape.length !== 2 ||
        !frame.shape.every((n) => Number.isSafeInteger(n) && n > 0) ||
        frame.data.byteLength !== frame.shape[0]! * frame.shape[1]! * 4)
      throw new Error(`Preview not ready (${name})`);
    entries.push([name, { image: makeImage(frame), meta: frame.meta }]);
    manifest[name] = frame.meta;
  }
  const names=new Set<string>();
  for(const artifact of capture.artifacts??[]) {
    // A flat, bounded filename is the only permitted output location. Never
    // allow an artifact to shadow one of the held image/meta resources.
    if(!/^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)+$/.test(artifact.name) ||
       /^(left|right|center|wide|diff|fovea|external-telemetry)\.(json|png|tiff|jpg)$/i.test(artifact.name) ||
       names.has(artifact.name) || typeof artifact.content!=="string" || artifact.content.length>32*1024*1024)
      throw new Error("Invalid capture artifact");
    names.add(artifact.name);
    entries.push([artifact.name,{artifact:artifact.content}]);
  }
  store.clear();
  for (const [name, entry] of entries) store.set(name, entry);
  return manifest;
}
