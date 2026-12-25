// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The calibration target on a display: draws it on the display's own pixels and joins
// the connector as `target`. FoveaCam serves it at `/target` as one self-contained file.
// spec: docs/spec/orchestration/orchestrator-runtime.md#target-page

import { connect, type CommandDefinition } from "../../scripts/connector-client/client";
import { ConnectorError } from "../../lib/connector/types";
import {
  displayFaults, layoutName, NOTHING_ENTERED, panelPitch, TARGET_KIND, TARGET_PEER,
  type EnteredPanel, type MeasuredDisplay, type TargetDescription,
} from "../../lib/target-display";
import { layoutTarget, REVISIONS, targetFault, type TargetSpec } from "../../lib/target-pattern";
import { rasterTarget } from "../../lib/target-raster";

const STORE = "foveacam.target.panel";
const PRESENT_MS = 1_000;

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const canvas = $<HTMLCanvasElement>("canvas"), form = $<HTMLFormElement>("form");
const size = $<HTMLInputElement>("#size"), unit = $<HTMLSelectElement>("#unit"), native = $<HTMLInputElement>("#native");
// On a wide-gamut panel sRGB green also lights the red and blue subpixels.
const colorSpace: PredefinedColorSpace = matchMedia("(color-gamut: p3)").matches ? "display-p3" : "srgb";
const context = canvas.getContext("2d", { alpha: false, colorSpace })!;

let entered = readEntered();
let distanceMm = 1500, revision = 0, level = 1, drawn = 0, exact = false;
let layout: string | null = null;

function readEntered(): EnteredPanel {
  try {
    return { ...NOTHING_ENTERED, ...JSON.parse(localStorage.getItem(STORE) ?? "{}") };
  } catch {
    return NOTHING_ENTERED;
  }
}

function measured(): MeasuredDisplay {
  const { width, height } = canvas;
  const fullscreen = !!document.fullscreenElement || matchMedia("(display-mode: fullscreen)").matches
    || (innerWidth === screen.width && innerHeight === screen.height);
  // Browser zoom changes devicePixelRatio but not `screen`; the full-screen canvas knows better.
  const ratio = fullscreen ? width / screen.width : devicePixelRatio;
  return {
    width, height, fullscreen, devicePixelRatio, exact: exact && (visualViewport?.scale ?? 1) === 1,
    panelWidth: Math.round(screen.width * ratio), panelHeight: Math.round(screen.height * ratio),
  };
}

function spec(): TargetSpec {
  const { width, height } = canvas;
  return { width, height, ...panelPitch(measured(), entered), distanceMm, revision };
}

function describe(): TargetDescription {
  const display = measured(), now = spec();
  return { layout, revision, drawn, level, spec: now, measured: display, entered, faults: displayFaults(now, display, entered) };
}

/** Replaces the whole picture at once; a new picture has a new revision. */
function draw(next = (revision + 1) % REVISIONS): void {
  revision = next;
  drawn++;
  const { width, height } = canvas, wanted = spec();
  const image = new ImageData(width, height, { colorSpace }), pixels = new Uint32Array(image.data.buffer).fill(0xff000000);
  layout = null;
  if (!targetFault(wanted)) {
    const target = layoutTarget(wanted), green = rasterTarget(target, Math.round(255 * level));
    for (let i = 0; i < green.length; i++) pixels[i]! |= green[i]! << 8;
    layout = layoutName(target);
  }
  context.putImageData(image, 0, 0);
  announce();
}

/** Resolves once the frame with the last drawing has been handed to the display. */
async function presented(signal: AbortSignal): Promise<TargetDescription> {
  const mark = drawn;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new ConnectorError("not_presented", "The page is hidden or the display is asleep.")), PRESENT_MS);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    // The first callback runs before the frame that carries the drawing, the second after it.
    requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(timer); resolve(); }));
  });
  if (mark !== drawn) throw new ConnectorError("changed", "The picture was drawn again meanwhile.");
  return describe();
}

const commands: Record<string, CommandDefinition> = {
  describe: { handler: describe },
  show: {
    description: "Draw the target; done once it is on the display. distanceMm: rough distance to the rig",
    args: { type: "object", properties: { revision: { type: "number" }, distanceMm: { type: "number" } }, additionalProperties: false },
    handler(args: { revision?: number; distanceMm?: number } | undefined, { signal }) {
      const next = args?.revision ?? (revision + 1) % REVISIONS, distance = args?.distanceMm ?? distanceMm;
      if (!Number.isInteger(next) || next < 0 || next >= REVISIONS) throw new ConnectorError("invalid_args", `revision must be a whole number from 0 to ${REVISIONS - 1}.`);
      if (!(distance > 0)) throw new ConnectorError("invalid_args", "distanceMm must be above 0.");
      const fault = targetFault({ ...spec(), distanceMm: distance });
      if (fault) throw new ConnectorError(fault, fault === "panel_small" ? "The panel is too small for this distance." : "The panel's pixels are too coarse for this distance.");
      distanceMm = distance;
      draw(next);
      return presented(signal);
    },
  },
  level: {
    description: "Green of the dots over full scale, 0-1; 0 blanks the display. Done once it is on the display",
    args: { type: "object", properties: { value: { type: "number" } }, required: ["value"], additionalProperties: false },
    handler({ value }: { value: number }, { signal }) {
      if (!(value >= 0 && value <= 1)) throw new ConnectorError("invalid_args", "value must be from 0 to 1.");
      level = value;
      // The same dots: the revision stays.
      draw(revision);
      return presented(signal);
    },
  },
};

const client = connect(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/connect`, { name: TARGET_PEER, kind: TARGET_KIND });
let link: { mark: string; tone: string; text: string } = { mark: "⚠", tone: "warning", text: "FoveaCam not connected" };
client.on("open", () => { link = { mark: "✓", tone: "ok", text: "FoveaCam" }; showSetup(); });
client.on("close", ({ replaced }) => {
  link = replaced ? { mark: "✕", tone: "fault", text: "Another page took over" } : { mark: "⚠", tone: "warning", text: "FoveaCam not connected" };
  if (!replaced) return showSetup();
  // Nobody controls this page any more.
  level = 0;
  draw(revision);
});

function line(id: string, { mark, tone, text }: typeof link) {
  const glyph = Object.assign(document.createElement("span"), { className: tone, textContent: mark });
  $(id).replaceChildren(glyph, text);
}

function showSetup() {
  const { measured: { panelWidth, panelHeight, devicePixelRatio, fullscreen }, faults } = describe();
  document.documentElement.classList.toggle("covering", fullscreen);
  const scaled = faults.includes("scaled");
  const text = `${panelWidth} × ${panelHeight} px  ×${Number(devicePixelRatio.toFixed(3))}`;
  line("#screen", scaled ? { mark: "⚠", tone: "warning", text: `${text}  scaled` } : { mark: "✓", tone: "ok", text });
  line("#link", link);
}

/** The connector shows a list only when it changes, so its text carries the state. */
function announce() {
  const { width, height } = canvas, { faults } = describe();
  commands.describe!.description = [`${width} × ${height} px`, `revision ${revision}`, `drawing ${drawn}`, ...faults].join(", ");
  client.register(commands);
  showSetup();
}

function resize(width: number, height: number, isExact: boolean) {
  if (!width || !height || (width === canvas.width && height === canvas.height && drawn)) return;
  exact = isExact;
  canvas.width = width;
  canvas.height = height;
  // Before this frame is painted, so no stretched picture is ever shown.
  draw();
}

const observer = new ResizeObserver(([entry]) => {
  const box = entry!.devicePixelContentBoxSize?.[0];
  if (box) {
    // Off by more than the rounding of innerWidth: the reported box is not the display's, as under emulation.
    const near = (px: number, css: number) => Math.abs(px - css * devicePixelRatio) <= devicePixelRatio;
    return resize(box.inlineSize, box.blockSize, near(box.inlineSize, innerWidth) && near(box.blockSize, innerHeight));
  }
  // Without device pixel boxes (Safari) only a whole product is known to be exact.
  const w = innerWidth * devicePixelRatio, h = innerHeight * devicePixelRatio;
  resize(Math.round(w), Math.round(h), Number.isInteger(w) && Number.isInteger(h));
});
try {
  observer.observe(canvas, { box: "device-pixel-content-box" });
} catch {
  observer.observe(canvas);
}
addEventListener("resize", announce);
document.addEventListener("fullscreenchange", announce);
visualViewport?.addEventListener("resize", announce);

// Only a secure page may keep the display awake; on a plain http address the system decides.
const stayAwake = () => { if (!document.hidden) void navigator.wakeLock?.request("screen").catch(() => {}); };
document.addEventListener("visibilitychange", stayAwake);
stayAwake();

size.value = entered.size?.toString() ?? "";
unit.value = entered.unit;
native.value = entered.nativeWidth?.toString() ?? "";
form.addEventListener("change", () => {
  if (!form.checkValidity()) return;
  const number = (field: HTMLInputElement) => field.value ? field.valueAsNumber : null;
  entered = { size: number(size), unit: unit.value as EnteredPanel["unit"], nativeWidth: number(native) };
  localStorage.setItem(STORE, JSON.stringify(entered));
  draw();
});
form.addEventListener("submit", event => {
  event.preventDefault();
  void document.documentElement.requestFullscreen({ navigationUI: "hide" });
});
