// Every app window over its contract's defaults, as it opens with nothing connected:
// no button that uses the rig may be enabled, and a disabled one says why.
import { describe, expect, it, vi } from "vitest";
import { createSSRApp, h, Suspense, type Component } from "vue";
import { renderToString } from "vue/server-renderer";
import type { Contract } from "@lib/orchestrator/protocol";
import { appRegistry } from "@src/windows/app-registry";
import { current_capture } from "@src/capture";
import { current_recording } from "@src/record";

vi.mock("@lib/orchestrator/client", async () => {
  const { reactive, ref } = await import("vue");
  const session = (contract: Contract) => ({
    state: reactive(structuredClone(contract.state)), telemetry: reactive(structuredClone(contract.telemetry)),
    status: reactive({ error: null, progress: null, warnings: [] }),
    call: async () => {}, frame: () => ({ payload: ref(null) }), view: () => ref(null),
  });
  const { controller } = await import("@lib/orchestrator/contracts");
  return {
    useSession: session, useController: () => session(controller),
    useFrames: (_: unknown, names: string[]) => Object.fromEntries(names.map(name => [name, { payload: ref(null) }])),
    usePipeView: () => ref(null), usePipeFrame: () => ref(null), usePipeSamples: () => ref(null), usePidOverride: () => ({ value: ref(null), overridden: ref(false), begin() {}, end() {} }),
    useSessionStatus: () => ({ error: null, progress: null }),
    payloadToMat: () => null, reportToTray() {}, bindField: () => ref(null), errorTray: [],
  };
});
vi.mock("@lib/store", async () => {
  const { reactive } = await import("vue");
  return { default: { open: async (_: string, value: object = {}) => reactive(value), read: async (_: unknown, value: unknown) => value } };
});
vi.mock("@lib/surface/client", () => ({ surface: { framesOf: () => undefined } }));
vi.mock("@src/connector/use-connector", async () => {
  const { ref } = await import("vue");
  const { NO_CONNECTOR } = await import("@src/connector/model");
  return { useConnectorState: () => ref(NO_CONNECTOR) };
});

const picture = (name: string) => ({ default: { name, render: () => null } });
vi.mock("@src/components/FrameView.vue", () => picture("picture"));
const open = () => ({ default: { setup: (_: unknown, { slots }: any) => () => slots.default?.({}) } });
vi.mock("@src/components/StreamView.vue", () => open());
vi.mock("@src/components/Drawer.vue", () => open());

const dom = globalThis as Record<string, any>;
/** Every method of the preload bridge, as a subscription nothing answers. */
const foveaBridge = new Proxy({}, { get: (_, name) => (String(name).startsWith("on") ? () => () => {} : async () => undefined) });
dom.window ??= { addEventListener() {}, removeEventListener() {}, location: { href: "http://localhost/", search: "" }, foveaBridge, history: { replaceState() {} } };
dom.document ??= { getElementById: () => null, querySelector: () => null, addEventListener() {}, removeEventListener() {} };
dom.location ??= dom.window.location;
dom.history ??= dom.window.history;
dom.localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };
dom.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
dom.addEventListener ??= () => {};
dom.removeEventListener ??= () => {};

type Button = { text: string; primary: boolean; disabled: boolean; title: string };
const buttonsOf = (html: string): Button[] => [...html.matchAll(/<button([^>]*)>([\s\S]*?)<\/button>/g)].map(([, attrs, body]) => ({
  text: (body!.replace(/<[^>]*>/g, "").trim() || attrs!.match(/aria-label="([^"]*)"/)?.[1]) ?? "",
  primary: /ui-button--primary/.test(attrs!), disabled: /\s(aria-)?disabled(\s|=|$)/.test(attrs!), title: attrs!.match(/\stitle="([^"]*)"/)?.[1] ?? "",
}));
/** A question confirms inside a popover that its own button opens. */
const CONFIRMS = /\?$/;
/** What takes pictures, moves the mirrors or writes a calibration. */
const USES_RIG = /^(Start|Capture|Save|Apply|Raster|Finalize|Limits|Grid|Solve|Calibrate|Measure|tune|Continue|Resend|Auto Vergence$)/;

describe("with nothing connected", () => {
  it.each(Object.entries(appRegistry).filter(([, app]) => !app.dev))("%s offers no action on the rig", async (_id, { loader }) => {
    current_capture.value = current_recording.value = null;
    const view = (await loader()).default as Component;
    const app = createSSRApp({ render: () => h(Suspense, null, { default: () => h(view) }) });
    app.config.warnHandler = () => {};
    const errors: unknown[] = [];
    app.config.errorHandler = error => { errors.push(error); };
    const context: { teleports?: Record<string, string> } = {};
    const page = await renderToString(app, context).catch(error => { errors.push(error); return ""; });
    const html = page + Object.values(context.teleports ?? {}).join("");
    expect(errors).toEqual([]);
    const actions = buttonsOf(html).filter(({ text, primary }) => (primary || USES_RIG.test(text)) && !CONFIRMS.test(text));
    expect(actions.filter(({ disabled }) => !disabled)).toEqual([]);
    expect(actions.filter(({ title }) => !title)).toEqual([]);
  });
});
