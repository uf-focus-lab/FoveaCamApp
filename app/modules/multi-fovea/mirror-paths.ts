// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { computed, reactive, ref, shallowRef, watch } from "vue";
import type { Point2d } from "core/Geometry";
import type { Session } from "@lib/orchestrator/client";
import type { MirrorPaths, MultiFoveaContract } from "./contract";

export const mirrors = [
  { eye: "L", label: "Left mirror trajectory", color: "#39e6f0" },
  { eye: "R", label: "Right mirror trajectory", color: "#b3ef52" },
] as const;

export type OverlayPath = {
  eye: keyof MirrorPaths; color: string; id: string; points: string; exposure: string; stationary?: Point2d;
};

export function useMirrorPaths(session: Session<MultiFoveaContract>) {
  const pinned = reactive({ L: false, R: false });
  const preview = ref<keyof MirrorPaths>();
  const paths = shallowRef<MirrorPaths>();
  const visible = computed(() => mirrors.filter(({ eye }) => pinned[eye] || preview.value === eye));
  const overlay = computed<OverlayPath[]>(() => visible.value.flatMap(({ eye, color }) =>
    paths.value?.[eye].map(({ id, points, exposure: [open, close] }) => {
      const coords = points.map(p => p.x + "," + p.y);
      const exposed = coords.slice(open, close + 1);
      const stationary = exposed.every(p => p === coords[open]) ? points[open] : undefined;
      return { eye, color, id, points: coords.join(" "), exposure: exposed.join(" "), stationary };
    }) ?? []));

  let refreshing = false;
  let queued = false;
  watch(() => {
    if (!visible.value.length) return;
    const s = session.telemetry.rolling;
    // Each exposure adds a record; refresh every few.
    if (s.phase === "running") return JSON.stringify([Math.floor(s.visits / 8), s.revisions]);
  }, async key => {
    queued = !!key;
    if (!key) paths.value = undefined;
    if (refreshing) return;
    refreshing = true;
    while (queued) {
      queued = false;
      const next = await session.call("mirrorPaths", undefined).catch(() => undefined);
      if (visible.value.length && session.telemetry.rolling.phase === "running") paths.value = next;
    }
    refreshing = false;
  });

  function toggle(eye: keyof MirrorPaths) {
    pinned[eye] = !pinned[eye];
    preview.value = undefined;
  }
  return { pinned, preview, overlay, toggle };
}
