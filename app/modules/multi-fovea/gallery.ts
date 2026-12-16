// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { onScopeDispose, shallowRef, watch } from "vue";
import { readUrlParam, windowId } from "@lib/url-state";
import { deepEqual } from "@lib/store-patch";

export type GalleryTarget = {
  id: string;
  number: number;
  label: string;
  color: string;
  eyes: "L" | "R" | "stereo";
  enabled: boolean;
  pending?: boolean;
  steering?: boolean;
  hovered?: boolean;
};

type Snapshot = { rows: readonly GalleryTarget[]; selected: string | null };
type Message = { type: "ready" | "close" } | { type: "select"; id: string } | { type: "view"; view: Snapshot };

// Pixels stay on the native pipes.
function connect(owner: string, receive: (msg: Message) => void) {
  const channel = new BroadcastChannel("multi-fovea/gallery/" + owner);
  channel.onmessage = e => receive(e.data);
  return { send: (msg: Message) => channel.postMessage(msg), close: () => channel.close() };
}

export function useGallery(
  targets: () => readonly GalleryTarget[],
  selected: () => string | null | undefined,
  select: (id: string) => void,
) {
  const owner = typeof location === "undefined" ? null : windowId();
  if (owner) {
    let previous: Snapshot | undefined;
    const link = connect(owner, msg => {
      if (msg.type === "ready") publish(true);
      if (msg.type === "select" && targets().some(t => t.id === msg.id)) select(msg.id);
    });
    function publish(force = false) {
      const rows = targets().map(row => ({ ...row }));
      const view = { rows, selected: selected() ?? null };
      if (!force && deepEqual(previous, view)) return;
      previous = view;
      link.send({ type: "view", view });
    }
    watch([targets, selected], () => publish(), { deep: true });
    onScopeDispose(() => {
      link.send({ type: "close" });
      link.close();
    });
  }
  return { open: () => window.foveaBridge.openDebugWindow("multi-fovea", "gallery") };
}

export function useGalleryView() {
  const view = shallowRef<Snapshot>({ rows: [], selected: null });
  const link = connect(readUrlParam("owner")!, msg => {
    if (msg.type === "view") view.value = msg.view;
    if (msg.type === "close") window.close();
  });
  link.send({ type: "ready" });
  onScopeDispose(link.close);
  return {
    view,
    select(id: string) {
      view.value = { ...view.value, selected: id };
      link.send({ type: "select", id });
    },
  };
}
