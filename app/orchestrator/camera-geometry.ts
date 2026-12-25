// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// A leased camera's frame geometry and format, read from the device once: a graph
// change must not wait for a camera, nor fail because one is gone.
// spec: docs/spec/orchestration/stream-graph.md#description

export interface CameraGeometry {
  width: number;
  height: number;
  /** Canonical pixel-format name (`docs/schema/pixel-formats`). */
  pixel_format: string;
}

export interface GeometrySource {
  getFeatureInt(name: string): number;
  readonly pixel_format?: string;
}

const known = new WeakMap<object, CameraGeometry>();

/** Reads the device. The registry does so when it opens a camera, and every
 *  writer of the pixel format after it wrote. */
export function readGeometry(camera: GeometrySource): CameraGeometry {
  // Width and Height are integer GenICam nodes: the string accessor throws on them.
  const geometry = { width: camera.getFeatureInt("Width"), height: camera.getFeatureInt("Height"), pixel_format: camera.pixel_format ?? "" };
  known.set(camera, geometry);
  return geometry;
}

export const geometryOf = (camera: GeometrySource): CameraGeometry => known.get(camera) ?? readGeometry(camera);
