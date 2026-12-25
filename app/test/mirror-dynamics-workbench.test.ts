// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// The Mirror Dynamics workbench across the run's phases: the settings form is shown in every one
// (locked while running), and nothing above or below the stage changes its layout, so the stage never moves.
import { describe, expect, it, vi } from "vitest";
import { createRenderer, createSSRApp, h, nextTick, reactive, type App } from "vue";
import { renderToString } from "vue/server-renderer";
import { calibrateDynamics } from "@modules/calibrate-dynamics/contract";

type Telemetry = Record<string, unknown>;
const telemetry = reactive<Telemetry>({});
const stub = (name: string) => ({ default: { name: "stub-" + name, render: () => h("div", { class: "stub-" + name }) } });

vi.mock("@lib/orchestrator/client", () => ({
  useSession: () => ({ telemetry, call: async () => {}, frame: () => null }),
}));
vi.mock("@src/components/controller-session", async () => {
  const { ref } = await import("vue");
  return {
    controllerSession: () => ({ telemetry: {}, call: async () => {} }),
    useControllerGrant: () => ref(null),
    usePendingWrites: () => ref(0),
    useMirrorVoltRange: () => ref(170),
  };
});
vi.mock("@modules/calibrate-dynamics/OfflineAnalysis.vue", () => stub("offline"));
vi.mock("@modules/calibrate-dynamics/AimPicture.vue", () => stub("aim"));
vi.mock("@modules/calibrate-dynamics/PatternPicture.vue", () => stub("pattern"));
vi.mock("@modules/calibrate-dynamics/AxesPicture.vue", () => stub("axes"));
vi.mock("@modules/calibrate-dynamics/ScanGrid.vue", () => stub("grid"));
vi.mock("@modules/calibrate-dynamics/ResponseFigures.vue", () => stub("figures"));
vi.mock("@modules/calibrate-dynamics/ResonanceLadder.vue", () => stub("ladder"));
vi.mock("@modules/calibrate-dynamics/VerifyPicture.vue", () => stub("verify"));

const dom = globalThis as Record<string, unknown>;
dom.window ??= { addEventListener: () => {}, removeEventListener: () => {} };
dom.document ??= { getElementById: () => null, querySelector: () => null };
dom.HTMLButtonElement ??= class {};
dom.addEventListener ??= () => {};
dom.removeEventListener ??= () => {};

const { default: Workbench } = await import("@modules/calibrate-dynamics/index.vue");

const SETTINGS = { eye: "both", study: "response", source: "rig", hz: 1000, dutyPct: 1, thresholdPct: 3, gainDb: 17, amplitudeV: 0.5,
  aimLimitV: 34, autoGain: true, autoAlign: true };
const bounded = (value: number, half: number) => ({ value, min: value - half, max: value + half });
const AXIS = { resonanceHz: bounded(320, 0.5), q: bounded(29, 1), gainRadPerVolt: bounded(0.004, 0.0001), delayUs: bounded(60, 20),
  tiltLimitRad: 0.1 };
const RECORD = { x: AXIS, y: AXIS, filter: { model: "bessel5", measuredHz: 120, profileHz: [120, 0] }, voltageLimit: 170,
  slewVoltsPerMs: 100 };
const STORED = { L: RECORD, R: RECORD };
const MOVED = { ...RECORD, x: { ...AXIS, resonanceHz: bounded(310, 0.3) } };
const locked = () => ({ aim: "locked", pattern: "locked", axes: "locked", scan: "locked", fit: "locked", verify: "locked" });
const CUT = { cause: "lease", at: 0 };

/** The run's phases as the session publishes them. */
const PHASES: Record<string, Telemetry> = {
  idle: {},
  /** A fresh window before any run read the stored records. */
  launch: { stored: null },
  preparing: { phase: "preparing", settings: SETTINGS, step: "aim", busy: true, steps: { ...locked(), aim: "active" } },
  running: { phase: "running", settings: SETTINGS, stored: STORED, step: "pattern", busy: true,
    steps: { ...locked(), aim: "passed", pattern: "active" }, command: { peakV: { L: 12, R: 9 }, limitV: 34, over: false } },
  stopped: { stored: STORED, steps: { ...locked(), aim: "passed", pattern: "passed" }, step: "pattern" },
  cut: { phase: "restoring", settings: SETTINGS, stored: STORED, step: "aim", steps: { ...locked(), aim: "failed" }, cut: CUT,
    message: "" },
  /** Verify passed with every conflict answered and Save open: the state that looped on each telemetry update. */
  verified: { phase: "running", settings: SETTINGS, stored: STORED, step: "verify", busy: false,
    steps: { aim: "passed", pattern: "passed", axes: "passed", scan: "passed", fit: "passed", verify: "passed" },
    result: { status: "draft", issues: [], settings: SETTINGS, records: { L: { stored: RECORD, measured: MOVED, refined: MOVED,
      axes: { x: { verdict: "conflicts", measured: bounded(310, 0.3), stored: bounded(320, 0.5), gaps: {}, halfWidthPct: 0.1 },
        y: { verdict: "consistent", measured: bounded(320, 0.3), stored: bounded(320, 0.5), gaps: {}, halfWidthPct: 0.1 } } } } },
    choices: { L: { x: "replace" } } },
  /** The same records once the run ended: the answers stand, read-only. */
  ended: { stored: STORED, step: "verify",
    steps: { aim: "passed", pattern: "passed", axes: "passed", scan: "passed", fit: "passed", verify: "passed" },
    result: { status: "draft", issues: [], settings: SETTINGS, records: { L: { stored: RECORD, measured: MOVED, refined: MOVED,
      axes: { x: { verdict: "conflicts", measured: bounded(310, 0.3), stored: bounded(320, 0.5), gaps: {}, halfWidthPct: 0.1 },
        y: { verdict: "consistent", measured: bounded(320, 0.3), stored: bounded(320, 0.5), gaps: {}, halfWidthPct: 0.1 } } } } },
    choices: {} },
  saved: { stored: STORED, steps: { aim: "passed", pattern: "passed", axes: "passed", scan: "passed", fit: "passed", verify: "passed" },
    step: "verify", saved: { at: 1, state: "written", provisional: false, before: STORED, readBack: true } },
};

function show(phase: Telemetry) {
  for (const key of Object.keys(telemetry)) delete telemetry[key];
  Object.assign(telemetry, structuredClone(calibrateDynamics.telemetry), { stored: STORED, blocked: null }, phase);
}
/** Every Vue warning and error an app raised: a standing failure in every state. */
function listen(app: App) {
  const heard: string[] = [];
  app.config.warnHandler = message => { heard.push(message); };
  app.config.errorHandler = error => { heard.push(String(error) + " @ " + (error as Error).stack?.split("\n").slice(1, 4).join(" ")); };
  return heard;
}
async function render(phase: Telemetry) {
  show(phase);
  const app = createSSRApp({ render: () => h(Workbench) });
  const heard = listen(app);
  const html = await renderToString(app);
  expect(heard, "Vue warnings").toEqual([]);
  return html;
}

/** A renderer onto plain objects: mounted, the workbench re-renders and runs its watchers as in the window. */
type Node = { tag: string; children: Node[]; parent: Node | null; text: string; style: Record<string, string>;
  addEventListener(): void; removeEventListener(): void };
const node = (tag: string, text = ""): Node => ({ tag, children: [], parent: null, text, style: {},
  addEventListener() {}, removeEventListener() {} });
const { createApp: createLiveApp } = createRenderer<Node, Node>({
  createElement: tag => node(tag),
  createText: text => node("#text", text),
  createComment: text => node("#comment", text),
  setText: (n, text) => { n.text = text; },
  setElementText: (n, text) => { n.children = []; n.text = text; },
  insert: (child, parent, anchor) => {
    child.parent?.children.splice(child.parent.children.indexOf(child), 1);
    const at = anchor ? parent.children.indexOf(anchor) : -1;
    parent.children.splice(at < 0 ? parent.children.length : at, 0, child);
    child.parent = parent;
  },
  remove: child => { child.parent?.children.splice(child.parent.children.indexOf(child), 1); child.parent = null; },
  parentNode: n => n.parent,
  nextSibling: n => n.parent ? n.parent.children[n.parent.children.indexOf(n) + 1] ?? null : null,
  patchProp: () => {},
});
async function mountLive(phase: Telemetry) {
  show(phase);
  const app = createLiveApp({ render: () => h(Workbench) });
  const heard = listen(app);
  app.mount(node("root"));
  return { heard, app };
}

/** Classes that only paint: they never change a box's size or place. */
const PAINT_ONLY = new Set(["hidden", "error", "stale", "over", "worse", "decide", "primary", "pending", "ui-button--primary",
  "ui-button--default", "ui-button--danger", "ui-button--quiet", "is-pending", "is-pressed", "pressed", "muted", "faded", "changed",
  "fault", "ok", "warning", "idle", "active", "passed", "failed", "locked", "current", "viewing", "open", "neutral", "quiet", "left", "right"]);

/** Every element from the step rail to the footer, without text, titles, states or the stage's contents. */
function skeleton(html: string): string {
  const live = html.slice(html.indexOf('<main class="live"'));
  const withoutStage = live.replace(/(<div class="stage[^"]*"[^>]*>)[\s\S]*?(<footer)/, "$1</div>$2")
    // A state's glyph fills one fixed square whichever icon it draws.
    .replace(/<span class="state-glyph[^"]*"[^>]*>(<svg[\s\S]*?<\/svg>|<span class="mark"[^>]*><\/span>)<\/span>/g, "<i></i>")
    // The primary's count fits inside its minimum width (index.vue .primary).
    .replace(/<span class="count[^"]*"[^>]*>[^<]*<\/span>/g, "")
    // A records row is one fixed-height line whatever it holds.
    .replace(/<td class="pair"[^>]*>[\s\S]*?<\/td>/g, "<td></td>")
    .replace(/<svg[^>]*class="[^"]*\block\b[^"]*"[\s\S]*?<\/svg>|<span class="(question|dot)">\??<\/span>/g, "<i></i>");
  return [...withoutStage.matchAll(/<(\/?)([a-z][\w-]*)([^>]*)>/g)].map(([, close, tag, attrs]) => {
    if (close) return "/" + tag;
    const cls = /class="([^"]*)"/.exec(attrs)?.[1].split(/\s+/).filter(c => c && !PAINT_ONLY.has(c) && !/^(state-glyph|codicon)/.test(c))
      .sort().join(".") ?? "";
    return tag + (cls ? "." + cls : "");
  }).join(" ");
}

/** The form's controls: the eye buttons, number fields and toggles. */
function controls(html: string) {
  const start = html.indexOf('<section class="controls"');
  const form = html.slice(start, html.indexOf('<div class="actions"', start));
  return {
    form,
    fields: [...form.matchAll(/<input\b[^>]*>/g)].map(m => m[0]),
    buttons: [...form.matchAll(/<button\b[^>]*>/g)].map(m => m[0]),
  };
}

describe("Mirror Dynamics workbench", () => {
  it("shows the settings form idle and running, locked only while running", async () => {
    for (const [name, running] of [["idle", false], ["running", true]] as const) {
      const { form, fields, buttons } = controls(await render(PHASES[name]));
      // Nothing between the band and its controls hides them.
      expect(form, name).not.toMatch(/<template\b|display:\s*none|visibility:\s*hidden|class="[^"]*\bhidden\b/);
      expect(fields.length + buttons.length, name).toBeGreaterThanOrEqual(3 + 6 + 2);
      for (const label of ["Both", "Left", "Right", "PWM", "Duty", "Threshold", "Gain", "Drive", "Aim limit", "Auto gain", "Auto-align"])
        expect(form, `${name} ${label}`).toContain(label);
      const disabled = [...fields, ...buttons].filter(tag => /\sdisabled\b/.test(tag)).length;
      if (running) expect(disabled, name).toBe(fields.length + buttons.length);
      else expect(disabled, name).toBe(0);
    }
  });

  it("names a failed step's cause while running, and clears it once the run ended", async () => {
    const aim = { views: {}, pose: null, search: "outside-limit", limitV: 25, gainDb: {}, wideDetail: null, room: {}, situation: null,
      wideReach: null, needs: { L: { lo: 27.8, hi: 27.8 } }, unaimed: ["L"] };
    const failed = { settings: SETTINGS, step: "aim", steps: { ...locked(), aim: "failed" }, aim };
    const message = (html: string) => /<p class="[^"]*\bmessage\b[^"]*"[^>]*>([\s\S]*?)<\/p>/.exec(html)![1].replace(/<[^>]+>/g, "");
    expect(message(await render({ ...failed, phase: "running" }))).toBe("Aim · LED beyond the aim limit · L needs 27.8 V · limit ±25 V");
    expect(message(await render(failed))).toBe("");
  });

  it("names what the rig lacks and holds Start until it is there", async () => {
    const start = (html: string) => /<button[^>]*title="[^"]*"[^>]*>(?:(?!<\/button>)[\s\S])*Start(?:(?!<\/button>)[\s\S])*<\/button>/.exec(html)![0];
    const blocked = { code: "no_cameras", message: "Connect the L and R cameras" }, idle = { settings: SETTINGS, blocked };
    const html = await render(idle);
    expect(start(html)).toMatch(/ disabled/);
    expect(start(html)).toContain("no_cameras · Connect the L and R cameras");
    expect(html).toContain("Connect the L and R cameras</p>");
    expect(start(await render({ settings: SETTINGS }))).not.toMatch(/ disabled/);
  });

  it("asks for an answer only while a run can take one", async () => {
    const asks = (html: string) => ({
      outlined: /class="ui-segmented keep-replace open"/.test(html),
      rail: /<button[^>]*class="[^"]*\bdecide\b/.test(html),
      chip: /class="chip blocker(?! hidden)[^"]*\bdecide\b(?![^"]*\bhidden\b)/.test(html),
    });
    const open = { ...PHASES.verified, steps: { ...(PHASES.verified.steps as object), verify: "active" }, choices: {} };
    expect(asks(await render(open))).toEqual({ outlined: true, rail: true, chip: true });
    expect(asks(await render(PHASES.ended))).toEqual({ outlined: false, rail: false, chip: false });
  });

  it("settles once mounted, and stays settled as telemetry streams in, in every state", async () => {
    for (const [name, phase] of Object.entries(PHASES)) {
      const { heard, app } = await mountLive(phase);
      for (let tick = 0; tick < 5; tick++) {
        // Each telemetry frame replaces its objects, as the session's do.
        telemetry.verify = telemetry.verify ? { ...(telemetry.verify as object) } : null;
        telemetry.steps = { ...(telemetry.steps as object) };
        telemetry.command = { peakV: { L: tick, R: tick }, limitV: 34, over: false };
        await nextTick();
      }
      app.unmount();
      expect(heard, name).toEqual([]);
    }
  });

  it("keeps every box around the stage in one layout through a run", async () => {
    const shapes = Object.fromEntries(await Promise.all(Object.entries(PHASES).map(async ([name, phase]) =>
      [name, skeleton(await render(phase))] as const)));
    for (const [name, shape] of Object.entries(shapes)) expect(shape, name).toBe(shapes.idle);
  });
});
