// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { onScopeDispose, ref, watch, type Ref, type ShallowRef } from "vue";

/** Units of the drawing `part` belongs to in one px of the screen, so that text over a picture keeps
 *  its size at any size of the tile. 0 until the drawing has one. */
export function useOverlayUnits(part: Readonly<ShallowRef<SVGGraphicsElement | null>>): Readonly<Ref<number>> {
  const perPx = ref(0);
  const observer = new ResizeObserver(([entry]) => {
    const svg = entry!.target as SVGSVGElement, { width, height } = entry!.contentRect, box = svg.viewBox.baseVal;
    perPx.value = width && height ? Math.max(box.width / width, box.height / height) : 0;
  });
  watch(part, (element) => {
    observer.disconnect();
    if (element?.ownerSVGElement) observer.observe(element.ownerSVGElement);
  }, { immediate: true, flush: "post" });
  onScopeDispose(() => observer.disconnect());
  return perPx;
}
