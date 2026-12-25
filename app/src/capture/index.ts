// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Thin renderer facade over a capturable session's capture commands (the
// orchestrator does the camera/vision work, held server-side until save). Typed
// on the minimal `CapturableContract` so any app spreading the capture mixin can
// construct one; keeps the save-path UI state (`SavePath`).
// CONSUMER CONTRACT (out-of-fence callers depend on these): the PUBLIC method
// names (`capture`/`getPreview`/`save`/`discard`) and the `current_capture`
// global-registration shape the title bar gates on are unchanged.

import { onScopeDispose, shallowRef } from "vue";
import { SavePath } from "@lib/save-path";
import { notReady } from "@src/components/not-ready";
import type { FramePayload } from "@lib/orchestrator/protocol";
import type { Session } from "@lib/orchestrator/client";
import type { CapturableContract } from "./contract";
import { snapshotPreviewCapture, type PreviewCapture, type PreviewCaptureFrames, type CaptureArtifact } from "@lib/capture-preview";

export type PreviewCaptureSource = {
  source(): Promise<PreviewCaptureFrames>;
  png16?(): boolean;
  /** Holds what is read out now, for the frames that arrive a moment later. */
  artifacts?(): (snapshot: PreviewCapture) => CaptureArtifact[];
  stage(snapshot: PreviewCapture): Promise<void>;
};

export const current_capture = shallowRef<Capture<CapturableContract> | null>(null);

export default class Capture<C extends CapturableContract = CapturableContract> extends SavePath {
  constructor(
    public readonly session: Session<C>,
    namespace: string,
    private readonly previewCapture?: PreviewCaptureSource,
  ) {
    super(namespace, "capture");
    if (current_capture.value !== null)
      throw new Error(
        `A capture is already in progress for namespace "${current_capture.value.namespace}".`,
      );
    current_capture.value = this as unknown as Capture<CapturableContract>;
    onScopeDispose(() => this.dispose());
  }

  dispose() {
    if ((current_capture.value as unknown) === this) current_capture.value = null;
  }

  /** Why there is no picture to capture; null when there is. */
  get unavailable(): string | null {
    return notReady(this.session);
  }

  get usesPreviewSource(): boolean {
    return this.previewCapture !== undefined;
  }

  private async snapshotPreview(): Promise<PreviewCapture> {
    const source = this.previewCapture!;
    const png16 = source.png16?.();
    const artifacts = source.artifacts?.();
    const snapshot = snapshotPreviewCapture(await source.source());
    if (png16 !== undefined) snapshot.png16 = png16;
    snapshot.artifacts = artifacts?.(snapshot);
    return snapshot;
  }

  /** Run ONE capture shot. `tag` accumulates an indexed resource (a raster
   *  shot); absent/0 starts a fresh accumulation. Awaitable — resolves once the
   *  node has stacked + held that shot. */
  async capture(tag?: number): Promise<void> {
    if (this.previewCapture) return this.previewCapture.stage(await this.snapshotPreview());
    return this.session.call("captureShot", { tag });
  }

  /** Capture and save independently of the preview window's pending resources. */
  async quickSave(): Promise<string> {
    // The frames on screen at the shortcut: asked for before path IO.
    const preview = this.previewCapture ? await this.snapshotPreview() : undefined;
    const { path, commit } = await this.destination();
    const saved = await this.session.call("quickCapture", { path, preview });
    await commit();
    return saved;
  }

  /** Pull one held resource's ACTUAL data, downconverted to 8-bit BGRA by the
   *  node. `index` selects an entry of a raster resource. */
  getPreview(resource: string, index?: number): Promise<FramePayload | null> {
    return this.session.call("getCapturePreview", { resource, index });
  }

  async saveAs(directory: string, sequence: string, format: string): Promise<void> {
    const { path, commit } = await this.destination(directory, sequence);
    if (await window.foveaBridge.pathExists(path))
      throw new Error(`Capture destination already exists: ${path}`);
    await this.save(path, format);
    await commit();
  }

  save(path: string, format: string): Promise<void> {
    return this.session.call("saveCapture", { path, format });
  }

  discard(): Promise<void> {
    return this.session.call("discardCapture", undefined);
  }
}
