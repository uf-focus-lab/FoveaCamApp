// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { onScopeDispose, shallowRef, watch, type Ref } from "vue";
import type { Mat } from "core/Vision";
import { surface, type FrameFeed } from "./client.js";
import type { PictureFormat } from "./stages.js";

const FORMATS: Record<number, PictureFormat> = { 1: "gray8", 3: "rgb8", 4: "rgba8" };

/** A picture this page has as a feed of the surface, copied there on each change. */
export function pagePicture(mat: () => Mat | null | undefined): Readonly<Ref<FrameFeed | null>> {
  const feed = shallowRef<FrameFeed | null>(null);
  let opened: ReturnType<typeof surface.openPixels> | undefined;
  watch([mat, surface.generation], ([picture]) => {
    if (!picture) return void (feed.value = null);
    const { channels, shape: [height = 0, width = 0] } = picture;
    const format = picture instanceof Uint8Array ? FORMATS[channels] : undefined;
    if (!format || !width || !height) {
      console.error("FrameView: expected 8-bit pixels of 1, 3 or 4 channels, got", picture);
      return void (feed.value = null);
    }
    opened ??= surface.openPixels();
    const start = picture.byteOffset;
    const data = (picture.buffer as ArrayBuffer).slice(start, start + width * height * channels);
    opened.put({ data, width, height, format });
    const { shape, channels: before } = feed.value ?? {};
    if (shape?.[0] !== height || shape[1] !== width || before !== channels)
      feed.value = { ring: opened.source, shape: [height, width], channels };
  }, { immediate: true });
  onScopeDispose(() => opened?.close());
  return feed;
}
