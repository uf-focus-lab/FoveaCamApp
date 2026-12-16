// TeleCanvas push target: main derives it from the config document and broadcasts
// it to every window; the Pusher resolves it to the URL it PUTs to.

import { describe, expect, it } from "vitest";
import {
  DEFAULT_TELECANVAS_PORT,
  IDLE_TELECANVAS_TARGET,
  teleCanvasTarget,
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

describe("teleCanvasTarget", () => {
  it("host mode targets this machine's own server on the configured port", () => {
    expect(teleCanvasTarget({ mode: "host", url: "", port: 8100 })).toBe(
      "http://127.0.0.1:8100/",
    );
    expect(teleCanvasTarget({ mode: "host", url: "ignored", port: 9000 })).toBe(
      "http://127.0.0.1:9000/",
    );
  });

  it("host mode falls back to the default port when port is 0/NaN", () => {
    expect(teleCanvasTarget({ mode: "host", url: "", port: 0 })).toBe(
      `http://127.0.0.1:${DEFAULT_TELECANVAS_PORT}/`,
    );
    expect(
      teleCanvasTarget({ mode: "host", url: "", port: Number.NaN }),
    ).toBe(`http://127.0.0.1:${DEFAULT_TELECANVAS_PORT}/`);
  });

  it("client mode targets the configured remote URL", () => {
    expect(
      teleCanvasTarget({ mode: "client", url: "http://tv.local:8100/", port: 8100 }),
    ).toBe("http://tv.local:8100/");
  });

  it("client mode with an empty URL is disabled (empty target)", () => {
    expect(teleCanvasTarget({ mode: "client", url: "", port: 8100 })).toBe("");
  });

  it("the idle default is a disabled client target", () => {
    expect(IDLE_TELECANVAS_TARGET.mode).toBe("client");
    expect(teleCanvasTarget(IDLE_TELECANVAS_TARGET)).toBe("");
  });
});
