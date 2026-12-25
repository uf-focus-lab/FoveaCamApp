// A projection of the center tile draws what the tile draws, in every mode.
// spec: docs/spec/application/projection.md#stages
import { effectScope, nextTick, ref, shallowRef } from "vue";
import { afterEach, expect, it, vi } from "vitest";
import type { CenterView } from "@src/composables/center-view";
import { describeTile, paneFromDescriptor, parsePane, serializePane, type Pane } from "@lib/projection/descriptor";
import type { FrameFeed } from "@lib/surface/client";

const feed = (id: string) => ({ source: { kind: "pipe", id }, ring: 1, shape: [2, 2], channels: 4 }) as FrameFeed;
vi.mock("@lib/orchestrator/client", () => ({ usePipeView: (id: () => string | null) => ({ get value() { return id() && feed(id()!); } }) }));
vi.mock("@lib/config", () => ({ useConfigRef: async () => ref("BR") }));
const { useCenterView } = await import("@src/composables/center-view");
const { followTile, publishTile } = await import("@src/composables/tile-stages");

const scopes: ReturnType<typeof effectScope>[] = [];
const scoped = <T>(run: () => T): T => {
  const scope = effectScope();
  scopes.push(scope);
  return scope.run(run)!;
};
afterEach(() => scopes.splice(0).forEach((scope) => scope.stop()));

function center() {
  const view = ref<CenterView>("sliced"), x = ref(10);
  const { picture } = scoped(() => useCenterView(() => view.value, {
    sliced: () => ({ feed: feed("wide"), stages: { crop: { x: x.value, y: 0, width: 4, height: 3 } } }),
    left: () => feed("left"),
    right: () => feed("right"),
    disparity: "sgbm",
  }));
  return { view, x, picture };
}
const projected = (tile: Parameters<typeof describeTile>[0]): Pane => parsePane(serializePane(paneFromDescriptor({ ...describeTile(tile)!, tile: "w/1" })))!;

it("carries both streams and the stages of every mode through the window's address", async () => {
  const { view, picture } = center();
  await nextTick();
  const pipe = (id: string) => ({ kind: "pipe", id });
  expect(projected(picture.value)).toMatchObject({ source: pipe("wide"), stages: { crop: { x: 10, y: 0, width: 4, height: 3 } } });
  view.value = "anaglyph";
  expect(projected(picture.value)).toMatchObject({ source: pipe("left"), other: pipe("right"), stages: { mix: { mode: "anaglyph", style: "BR" } } });
  view.value = "disparity";
  expect(projected(picture.value)).toMatchObject({ source: pipe("left"), other: pipe("right"), stages: { mix: { mode: "difference" } } });
  view.value = "sgbm";
  expect(projected(picture.value)).toMatchObject({ source: pipe("sgbm"), stages: { range: { min: expect.any(Number) }, colormap: "turbo" } });
  expect(projected({ feed: feed("plain") }).stages).toBeUndefined();
  expect(describeTile({ ...picture.value, feed: feed("left"), other: null, stages: { mix: { mode: "difference" } } })).toBeNull();
});

it("follows the tile's stages while it shows the same stream", async () => {
  const { view, x, picture } = center();
  scoped(() => publishTile("w/1", () => describeTile(picture.value)));
  const stages = scoped(() => followTile(projected(picture.value)));
  x.value = 30;
  await vi.waitFor(() => expect(stages.value.crop?.x).toBe(30));
  view.value = "sgbm";
  await nextTick();
  await new Promise((done) => setTimeout(done, 20));
  expect(stages.value).toEqual({ crop: { x: 30, y: 0, width: 4, height: 3 } });
  view.value = "sliced";
  x.value = 50;
  await vi.waitFor(() => expect(stages.value.crop?.x).toBe(50));
});

it("drops stages it cannot read rather than drawing something else", () => {
  const wire = JSON.parse(serializePane({ id: "a", source: { kind: "pipe", id: "p" } }));
  wire.pane.stages = { mix: { mode: "anaglyph", style: "constructor" } };
  expect(parsePane(JSON.stringify(wire))!.stages).toBeUndefined();
});
