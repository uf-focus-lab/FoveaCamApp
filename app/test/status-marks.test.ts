import { beforeAll, describe, expect, it } from "vitest";
import { createSSRApp, h, type Component } from "vue";
import { renderToString } from "vue/server-renderer";
import PendingWrites from "@src/components/PendingWrites.vue";
import ProfileMark from "@src/components/ProfileMark.vue";

const render = (component: Component, props: Record<string, unknown>) =>
  renderToString(createSSRApp({ render: () => h(component, props) }));

describe("PendingWrites", () => {
  it("keeps its space but hides at zero", async () => {
    const html = await render(PendingWrites, { count: 0 });
    expect(html).toContain("hidden");
    expect(html).not.toContain("title=");
  });

  it("shows the count with the waiting records in the tooltip", async () => {
    const html = await render(PendingWrites, { count: 2 });
    expect(html).not.toContain("hidden");
    expect(html).toContain(">2<");
    expect(html).toContain("2 records wait for the mirror drivers to disable before writing");
  });
});

describe("ProfileMark", () => {
  it.each([
    [{ profile: "lifted", grant: "granted" }, "lifted", "Lifted profile"],
    [{ profile: "baseline", grant: "noMirrorRecord" }, "refused", "no valid mirror record"],
    [{ profile: "baseline", grant: "notRequested" }, "idle", "lifted not requested"],
    [null, "idle", "controller disconnected"],
  ] as const)("marks %o as %s", async (grant, state, title) => {
    const html = await render(ProfileMark, { grant });
    expect(html).toContain(`profile-mark ${state}`);
    expect(html).toContain(title);
  });
});

describe("PosView", () => {
  let PosView: Component;
  beforeAll(async () => {
    (globalThis as { window?: object }).window ??= {};
    PosView = (await import("@src/components/PosView.vue")).default;
  });

  it("draws the head and readouts at a known pose", async () => {
    const html = await render(PosView, { pos: { x: 10, y: -5 }, lim: 100 });
    expect(html).not.toContain("headless");
    expect(html).toContain("+10.0V");
  });

  it("draws a grey pad without a head while the pose is unknown", async () => {
    const html = await render(PosView, { pos: null, lim: 100 });
    expect(html).toContain("headless");
    expect(html).not.toContain("V</text>");
    expect(html).not.toContain("<line");
  });
});

describe("UiPosView", () => {
  const pad = async (pos: { x: number; y: number } | null) =>
    render((await import("@src/ui/UiPosView.vue")).default, { pos, lim: 100, interactive: true });

  it("draws the marker and readouts at a known pose", async () => {
    const html = await pad({ x: 10, y: -5 });
    expect(html).toContain("pos-marker");
    expect(html).toContain("+10.0 V");
    expect(html).not.toContain("is-disabled");
  });

  it("stands dimmed, without marker, readouts or a tab stop, while the pose is unknown", async () => {
    const html = await pad(null);
    expect(html).toContain("is-disabled");
    expect(html).toContain("Position unknown");
    for (const part of ["pos-marker", "pos-reading", "tabindex"]) expect(html).not.toContain(part);
  });
});
