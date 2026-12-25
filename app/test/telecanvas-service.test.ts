import { expect, it, vi } from "vitest";
import type { ConnectorHub } from "../electron/connector-hub";
import { createTeleCanvasService } from "../electron/telecanvas-service";
import type { StoreMain } from "../electron/store-main";

vi.mock("electron", () => ({ utilityProcess: {} }));
vi.mock("../electron/ipc", () => ({ broadcast: vi.fn(), handle: vi.fn(), onFrom: vi.fn() }));

it("dials the configured server once per change of the target", async () => {
  let update!: (config: object) => void;
  const storeMain = {
    async watch(path: string[], _fallback: object, listener: typeof update) {
      if (path[0] === "config") update = listener;
      return () => {};
    },
  } as StoreMain;
  const dialTeleCanvas = vi.fn();
  await createTeleCanvasService({ dir: "", storeMain, connector: { dispatcher: {}, onList: () => {}, dialTeleCanvas } as unknown as ConnectorHub }).start();
  update({ tele_canvas_url: "http://a/" });
  update({ tele_canvas_url: "http://a/", theme: "dark" });
  update({ tele_canvas_url: "http://b:8100/" });
  update({ tele_canvas_url: "http://b:8100/", tele_canvas_mode: "page" });
  expect(dialTeleCanvas.mock.calls).toEqual([["ws://a/connect"], ["ws://b:8100/connect"], [null]]);
});
