import { afterEach, beforeAll, expect, it } from "vitest";
import { createSSRApp, h, ref, type Component } from "vue";
import { renderToString } from "vue/server-renderer";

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
