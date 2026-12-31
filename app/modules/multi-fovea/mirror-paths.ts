// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { computed, onScopeDispose, reactive, ref, shallowRef, watch } from "vue";
import type { Point2d } from "core/Geometry";
import type { Session } from "@lib/orchestrator/client";
import type { MirrorPaths, MultiFoveaContract } from "./contract";
import { THEME } from "@lib/camera-config";
import type { MirrorScope } from "./mirror-scope";

export const mirrors = [
  { eye: "L", label: "Left mirror trajectory", color: THEME.L },
  { eye: "R", label: "Right mirror trajectory", color: THEME.R },
] as const;

/** Trajectory overlay per eye when the panel opens. */
export const OVERLAY_PINNED: Readonly<Record<keyof MirrorPaths, boolean>> = { L: true, R: true };
const SCOPE_REFRESH_MS = 250;

export type OverlayPath = {
  eye: keyof MirrorPaths; color: string; id: string; points: string; exposure: string; stationary?: Point2d; asked?: string;
};

export function useMirrorPaths(session: Session<MultiFoveaContract>) {
  const pinned = reactive({ ...OVERLAY_PINNED });
  const preview = ref<keyof MirrorPaths>();
  const paths = shallowRef<MirrorPaths>();
  const visible = computed(() => mirrors.filter(({ eye }) => pinned[eye] || preview.value === eye));
  const overlay = computed<OverlayPath[]>(() => visible.value.flatMap(({ eye, color }) =>
    paths.value?.[eye].map(({ id, points, exposure: [open, close], asked }) => {
      const coords = points.map(p => p.x + "," + p.y);
      const exposed = coords.slice(open, close + 1);
      const stationary = exposed.every(p => p === coords[open]) ? points[open] : undefined;
      return { eye, color, id, points: coords.join(" "), exposure: exposed.join(" "), stationary,
        asked: asked?.map(p => p.x + "," + p.y).join(" ") };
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

/** The planned mirror scope of the running tour, refreshed at display rate while `shown`. */
export function useMirrorScope(session: Session<MultiFoveaContract>, shown: () => boolean = () => true) {
  const scope = shallowRef<MirrorScope | null>(null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let busy = false;
  let disposed = false;
  const running = () => session.telemetry.rolling.phase === "running";
  const live = () => running() && shown();
  async function refresh() {
    timer = undefined;
    if (disposed || busy || !live()) return;
    busy = true;
    const next = await session.call("mirrorScope", undefined).catch(() => null);
    busy = false;
    if (disposed) return;
    scope.value = running() ? next ?? scope.value : null;
    if (live()) timer = setTimeout(refresh, SCOPE_REFRESH_MS);
  }
  watch(live, on => {
    clearTimeout(timer);
    timer = undefined;
    if (on) void refresh();
  }, { immediate: true });
  watch(running, on => { if (!on) scope.value = null; });
  onScopeDispose(() => { disposed = true; clearTimeout(timer); });
  return scope;
}
