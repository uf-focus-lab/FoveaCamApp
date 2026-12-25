// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// A projected tile's stages, followed live by the panes that show it: a moved crop or
// another anaglyph style changes the projection too. Nothing is said without a follower.
// spec: docs/spec/application/projection.md#stages
import { onScopeDispose, shallowRef, watch, type Ref } from "vue";
import { samePicture, type Pane, type PaneDescriptor } from "@lib/projection/descriptor";
import { parseStages, type Stages } from "@lib/surface/stages";

const CHANNEL = "fovea:tile-stages";
type Said = { tile: string; shows: Pick<PaneDescriptor, "source" | "other" | "stages"> };
type Asked = { follow: string };

/** Tells the followers of `tile` what it shows, now and on each change. */
export function publishTile(tile: string, shows: () => PaneDescriptor | null): void {
  let followed = false;
  const channel = new BroadcastChannel(CHANNEL);
  const say = () => {
    const now = shows();
    if (followed && now) channel.postMessage(JSON.parse(JSON.stringify({ tile, shows: { source: now.source, other: now.other, stages: now.stages } } satisfies Said)));
  };
  channel.onmessage = ({ data }: MessageEvent<Partial<Asked>>) => {
    if (data.follow !== tile) return;
    followed = true;
    say();
  };
  watch(() => JSON.stringify(shows()), say);
  onScopeDispose(() => channel.close());
}

/** The stages `pane` is shown with: its own, then those of its tile while that shows the same streams. */
export function followTile(pane: Pane): Readonly<Ref<Stages>> {
  const stages = shallowRef<Stages>(pane.stages ?? {});
  if (!pane.tile) return stages;
  const channel = new BroadcastChannel(CHANNEL);
  channel.onmessage = ({ data }: MessageEvent<Partial<Said>>) => {
    if (data.tile === pane.tile && data.shows && samePicture(data.shows, pane)) stages.value = parseStages(data.shows.stages) ?? {};
  };
  channel.postMessage({ follow: pane.tile } satisfies Asked);
  onScopeDispose(() => channel.close());
  return stages;
}
