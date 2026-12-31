import { afterEach, beforeAll, expect, it } from "vitest";
import { createSSRApp, h, ref, type Component } from "vue";
import { renderToString } from "vue/server-renderer";
import { elapsedText } from "@src/record/elapsed";

let RecordButton: Component;
let current: typeof import("@src/record")["current_recording"];
beforeAll(async () => {
  (globalThis as { window?: object }).window ??= { addEventListener() {}, removeEventListener() {} };
  RecordButton = (await import("@src/record/RecordButton.vue")).default;
  current = (await import("@src/record")).current_recording;
});
afterEach(() => { current.value = null; });
const render = () => renderToString(createSSRApp({ render: () => h(RecordButton) }));

it("says why it is disabled in an app without recording", async () => {
  const html = await render();
  expect(html).toContain("disabled");
  expect(html).toContain('title="Recording is not available in this app"');
});

it("names its action in an app that records", async () => {
  current.value = { active: ref(false), streams: new Map() } as never;
  const html = await render();
  expect(html).not.toContain("disabled");
  expect(html).toContain('title="Recording settings"');
});

it("tells how long a recording runs until ten hours in five characters", () => {
  expect([0, 999, 31_000, 3_599_999, 3_600_000, 37_260_000].map(elapsedText)).toEqual(["00:00", "00:00", "00:31", "59:59", "1h00m", "10h21m"]);
});
