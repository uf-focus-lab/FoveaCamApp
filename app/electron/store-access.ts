// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Which stored documents a window may write: those its own UI writes, and no other.
// spec: docs/spec/application/windows.md#bridge
import { OVERLAY_DOC } from "@lib/calibration-overlay";
import { EXTRINSIC_STORE, INTRINSIC_STORE } from "@lib/calibration-records";
import type { WindowClass } from "@lib/windows";

/** `*` is one name. */
export const WRITABLE_DOCUMENTS: Partial<Record<WindowClass, readonly (readonly string[])[]>> = {
  app: [["config"]],
  viewer: [["config"]],
  config: [["config"], OVERLAY_DOC, ["triples", "*"], [EXTRINSIC_STORE, "*"], [INTRINSIC_STORE, "*"]],
};

export const mayWriteDocument = (kind: WindowClass | undefined, path: readonly string[]): boolean =>
  !!kind && !!WRITABLE_DOCUMENTS[kind]?.some((allowed) =>
    allowed.length === path.length && allowed.every((name, i) => name === "*" || name === path[i]));

/** The path, or a refusal that names the window. */
export function writablePath(kind: WindowClass | undefined, path: string[]): string[] {
  if (!mayWriteDocument(kind, path)) throw new Error(`The ${kind ?? "unknown"} window may not write ${path.join("/")}.`);
  return path;
}
