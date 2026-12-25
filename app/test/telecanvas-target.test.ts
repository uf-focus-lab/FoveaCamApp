// The TeleCanvas target main derives from the config document: where it PUTs, and which peer it dials.

import { describe, expect, it } from "vitest";
import {
  DEFAULT_TELECANVAS_PORT,
  IDLE_TELECANVAS_TARGET,
  teleCanvasDialUrl,
  teleCanvasPutUrl,
  teleCanvasTargetOf,
} from "@lib/telecanvas";

describe("teleCanvasTargetOf", () => {
  it("reads mode, url and port from the config document", () => {
    expect(teleCanvasTargetOf({ tele_canvas_mode: "host", tele_canvas_port: 9000, tele_canvas_url: "http://tv/" }))
      .toEqual({ mode: "host", port: 9000, url: "http://tv/" });
  });

  it("defaults a missing or unknown document to a disabled client target", () => {
    expect(teleCanvasTargetOf(undefined)).toEqual(IDLE_TELECANVAS_TARGET);
    expect(teleCanvasTargetOf({ tele_canvas_mode: "other" as never, tele_canvas_port: 0 }))
      .toEqual({ mode: "client", port: DEFAULT_TELECANVAS_PORT, url: "" });
  });
});

describe("teleCanvasPutUrl", () => {
  it("host mode targets this machine's own server on the configured port", () => {
    expect(teleCanvasPutUrl({ mode: "host", url: "", port: 8100 })).toBe(
      "http://127.0.0.1:8100/",
    );
    expect(teleCanvasPutUrl({ mode: "host", url: "ignored", port: 9000 })).toBe(
      "http://127.0.0.1:9000/",
    );
  });

  it("host mode falls back to the default port when port is 0/NaN", () => {
    expect(teleCanvasPutUrl({ mode: "host", url: "", port: 0 })).toBe(
      `http://127.0.0.1:${DEFAULT_TELECANVAS_PORT}/`,
    );
    expect(
      teleCanvasPutUrl({ mode: "host", url: "", port: Number.NaN }),
    ).toBe(`http://127.0.0.1:${DEFAULT_TELECANVAS_PORT}/`);
  });

  it("client mode targets the configured remote URL", () => {
    expect(
      teleCanvasPutUrl({ mode: "client", url: "http://tv.local:8100/", port: 8100 }),
    ).toBe("http://tv.local:8100/");
  });

  it("client mode with an empty URL is disabled (empty target)", () => {
    expect(teleCanvasPutUrl({ mode: "client", url: "", port: 8100 })).toBe("");
  });

  it("the idle default is a disabled client target", () => {
    expect(IDLE_TELECANVAS_TARGET.mode).toBe("client");
    expect(teleCanvasPutUrl(IDLE_TELECANVAS_TARGET)).toBe("");
  });
});

describe("teleCanvasDialUrl", () => {
  const of = (mode: "client" | "page" | "host", url: string) => teleCanvasDialUrl({ mode, url, port: 8100 });

  it("dials the server elsewhere, and nothing for a page or the app's own server", () => {
    expect(of("client", "http://tv.local:8100/")).toBe("ws://tv.local:8100/connect");
    expect([of("client", ""), of("client", "ftp://tv/"), of("page", "http://tv/"), of("host", "http://tv/")]).toEqual([null, null, null, null]);
    expect(teleCanvasPutUrl({ mode: "page", url: "http://tv/", port: 8100 })).toBe("");
  });
});
