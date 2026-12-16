import { expect, it, vi } from "vitest";
import { createTeleCanvasService } from "../electron/telecanvas-service";
import type { StoreMain } from "../electron/store-main";
import { broadcast } from "../electron/ipc";

vi.mock("electron", () => ({ utilityProcess: {} }));
vi.mock("../electron/ipc", () => ({ broadcast: vi.fn(), handle: vi.fn() }));

it("announces a client projection once per target change across config edits", async () => {
  let update!: (config: object) => void;
  const storeMain = {
    async watch(_path: string[], _fallback: object, listener: typeof update) {
      update = listener;
      return () => {};
    },
  } as StoreMain;
  await createTeleCanvasService({ dir: "", storeMain }).start();
  update({ tele_canvas_url: "http://a/" });
  update({ tele_canvas_url: "http://a/", theme: "dark" });
  update({ tele_canvas_url: "http://b/" });
  const urls = vi.mocked(broadcast).mock.calls.flatMap(([channel, data]) =>
    channel === "telecanvas:target" ? [(data as { url: string }).url] : []);
  expect(urls).toEqual(["http://a/", "http://b/"]);
});
