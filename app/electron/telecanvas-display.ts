// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The one writer of the TeleCanvas display: the canvas of the app's windows, or the
// calibration target while that holds the display. Electron-free.
// spec: docs/spec/orchestration/orchestrator-runtime.md#telecanvas

import type { ConnectorDispatcher, ProviderRoute } from "../lib/connector/dispatcher";
import {
  ConnectorError, connectorError, TARGET_PROVIDER,
  type CommandList, type ConnectorCommand, type ConnectorFault, type InvokeOptions,
} from "../lib/connector/types";
import { drawTarget, targetVoid, type ShownTarget, type TargetRequest, type TargetState, type TargetVoid } from "../lib/target-display";
import { REVISIONS } from "../lib/target-pattern";
import type { CanvasDelivery, CanvasStatus } from "../lib/telecanvas";
import {
  CANVAS_CALIBRATION, CANVAS_DESCRIBE, CANVAS_SHOW, CANVAS_WATCH, canvasDescription, canvasShown, DESCRIBE_LIMITS, displayKey, displayUrl, primaryViewer, SHOW_LIMITS, showArgs,
  TELECANVAS_PEER, WATCH_LIMITS, type CanvasDescription, type KnownDisplay, type Size,
} from "../lib/telecanvas-peer";

/** The name under which the windows' canvas is sent. */
const WHO = "foveacam";
const RETRY_MS = 2_000;
const DEFAULT_DISTANCE_MM = 1_500;
const TARGET_FAULTS = {
  panel_small: "The display is too small for this distance.",
  pixels_coarse: "The display's pixels are too coarse for this distance.",
};

const nothingOr = (properties: Record<string, { type: "number" }>): ConnectorCommand["args"] =>
  ({ anyOf: [{ type: "null" }, { type: "object", properties, additionalProperties: false }] });
const TARGET_COMMANDS: ConnectorCommand[] = [
  {
    name: "show", unavailable: null, args: nothingOr({ distanceMm: { type: "number" }, revision: { type: "number" }, level: { type: "number" } }),
    description: "Calibration target on the TeleCanvas display; done once it is on the glass",
  },
  { name: "describe", unavailable: null, args: nothingOr({}), description: "The target shown, and whether the display changed since" },
  { name: "clear", unavailable: null, args: nothingOr({}), description: "Give the display back to the app's canvas" },
];

export interface TeleCanvasDisplayDeps {
  dispatcher: Pick<ConnectorDispatcher, "invoke" | "repeat" | "offers" | "register" | "drop">;
  put(url: string, svg: string): Promise<void>;
  getJson(url: string): Promise<unknown>;
  /** What is remembered of the displays, by `displayKey`. */
  known(key: string): KnownDisplay | undefined;
  remember(key: string, display: KnownDisplay): void;
  /** The connection or the target changed. */
  onChange(): void;
}

export class TeleCanvasDisplay implements ProviderRoute {
  readonly goneCode = "app_closed";
  private putUrl = "";
  private connected = false;
  private canvas: { svg: string; from: number } | null = null;
  private readonly windows = new Set<number>();
  /** The canvas is not on the display yet. */
  private waiting = false;
  private sending: Promise<void> | null = null;
  private retry: ReturnType<typeof setTimeout> | undefined;
  /** The target has the display, or is about to. */
  private held = false;
  private asking: Promise<unknown> = Promise.resolve();
  private showing: Promise<unknown> = Promise.resolve();
  private request: TargetRequest = { distanceMm: DEFAULT_DISTANCE_MM, revision: REVISIONS - 1, level: 1 };
  private target: ShownTarget | null = null;
  /** Kept from the first look that found one, so a page covered for a moment is not forgotten. */
  private targetFault: TargetVoid | null = null;
  private delivery: CanvasDelivery | null = null;
  private display: CanvasDescription | null = null;
  private targetRefusal: ConnectorFault | null = null;
  /** The display tells every change by itself. */
  private watching = false;
  private watch: AbortController | null = null;
  /** Viewers that this connection has sent a remembered scale, and whether they took it. */
  private readonly restored = new Map<string, Promise<boolean>>();
  private displayFault: ConnectorError | null = null;

  constructor(private readonly deps: TeleCanvasDisplayDeps) {}

  // ---- Canvas ----------------------------------------------------------------

  /** Only the newest canvas counts. A window that was not open yet takes the display back from the target. */
  push(from: number, svg: string): void {
    const opened = !this.windows.has(from);
    this.windows.add(from);
    this.canvas = { svg, from };
    if (opened && this.target) this.release();
    else this.refill();
  }

  /** A closed window's canvas stays on the display but is never sent again. */
  forget(from: number): void {
    this.windows.delete(from);
    if (this.canvas?.from !== from) return;
    this.canvas = null;
    this.waiting = false;
  }

  setPutUrl(url: string): void {
    if (url === this.putUrl) return;
    this.putUrl = url;
    this.delivery = this.targetRefusal = null;
    this.refill();
  }

  /** Send the canvas again: a display that has just come up shows nothing. */
  refill(): void {
    this.waiting = !!this.canvas;
    this.pump();
  }

  /** At most one is on its way; what came meanwhile is sent after it, newest only. */
  private pump(): void {
    if (this.sending || this.held || !this.waiting || !this.canvas) return;
    if (!this.connected && !this.putUrl) return;
    clearTimeout(this.retry);
    this.waiting = false;
    this.sending = this.send(this.canvas.svg).then(({ presented, ...delivery }) => {
      this.sending = null;
      this.delivery = delivery;
      const news = presented?.some(id => !this.display?.viewers.some(v => v.id === id));
      if (news) void this.describe().catch(() => {});
      if (this.waiting || delivery.route === "put" || !delivery.fault) return this.pump();
      // A page may open, wake up or answer again at any time.
      this.waiting = !!this.canvas;
      this.retry = setTimeout(() => this.pump(), RETRY_MS);
      this.retry.unref();
    });
  }

  private async send(svg: string): Promise<CanvasDelivery & { presented?: string[] }> {
    const route = this.connected ? "show" : "put", started = performance.now();
    try {
      if (route === "put") {
        await this.deps.put(this.putUrl, svg);
        return { route, revision: null, ms: Math.round(performance.now() - started), fault: null };
      }
      const { revision, ms, presented } = canvasShown(await this.deps.dispatcher.repeat(WHO, CANVAS_SHOW, showArgs(svg), SHOW_LIMITS));
      return { route, revision, ms, fault: null, presented };
    } catch (error) {
      const { code, message } = connectorError(error);
      const fault = code === "superseded" ? null : { code: route === "put" ? "put_failed" : code, message };
      return { route, revision: null, ms: null, fault };
    }
  }

  // ---- The peer --------------------------------------------------------------

  /** Follows the connector's lists. */
  onList({ peer }: CommandList): void {
    if (peer !== TELECANVAS_PEER) return;
    const { dispatcher } = this.deps, connected = dispatcher.offers(CANVAS_SHOW);
    if (connected === this.connected) return;
    this.connected = connected;
    this.target = this.targetFault = this.targetRefusal = this.display = this.displayFault = this.delivery = null;
    this.watch?.abort();
    this.watch = null;
    this.watching = false;
    this.held = false;
    this.restored.clear();
    if (connected) dispatcher.register(TARGET_PROVIDER, this, TARGET_COMMANDS);
    else dispatcher.drop(TARGET_PROVIDER, this);
    this.refill();
    this.deps.onChange();
    if (!connected) return;
    void this.describe().catch(() => {});
    if (dispatcher.offers(CANVAS_WATCH)) void this.follow();
  }

  /** The app's one watch of this connection. Without it, or once it fails, the display is asked when someone wants to know. */
  private async follow(): Promise<void> {
    const watch = this.watch = new AbortController();
    const tell = (value: unknown) => {
      let display;
      try { display = canvasDescription(value); } catch { return watch.abort(); }
      this.watching = true;
      this.look(display);
      void this.exchangeScales(display);
      this.deps.onChange();
    };
    await this.deps.dispatcher.repeat(WHO, CANVAS_WATCH, {}, { ...WATCH_LIMITS, signal: watch.signal, onProgress: tell }).catch(() => {});
    if (this.watch === watch) this.watching = false;
  }

  /** Every description of the connected display passes here. */
  private look(display: CanvasDescription): void {
    const shape = (it: CanvasDescription) => { const v = primaryViewer(it); return v && `${v.id} ${v.px.w}x${v.px.h} ${v.pxPerMm}`; };
    if (this.display && shape(display) !== shape(this.display)) this.targetRefusal = null;
    [this.display, this.displayFault] = [display, null];
    if (this.target) this.targetFault ??= targetVoid(this.target, display);
  }

  /** One after another: the display takes one `describe` at a time. */
  private describe(): Promise<CanvasDescription> {
    const next = this.asking.then(() => this.ask());
    this.asking = next.catch(() => {});
    return next;
  }

  private async ask(): Promise<CanvasDescription> {
    try {
      const read = async () => canvasDescription(await this.deps.dispatcher.repeat(WHO, CANVAS_DESCRIBE, {}, DESCRIBE_LIMITS));
      let display = await read();
      if (await this.exchangeScales(display)) display = await read();
      this.look(display);
      return display;
    } catch (error) {
      const fault = connectorError(error);
      // Someone else is asking; the last answer stands.
      if (fault.code !== "busy") this.displayFault = fault;
      throw fault;
    }
  }

  /** Remembers the size of every calibrated full-screen page, and gives one that lost its scale the scale that fits. */
  private async exchangeScales({ viewers }: CanvasDescription): Promise<boolean> {
    const restoring = viewers.map((viewer) => {
      const { id, calibrated, pxPerMm, css, fullscreen } = viewer, key = displayKey(viewer);
      if (!fullscreen || !key) return false;
      const known = this.deps.known(key), widthMm = css.w / pxPerMm;
      if (calibrated) {
        if (Math.abs(widthMm - (known?.widthMm ?? 0)) > 1e-6) this.deps.remember(key, { ...known, widthMm });
        return false;
      }
      if (!known?.widthMm) return false;
      const sent = this.restored.get(id) ?? this.deps.dispatcher
        .invoke(WHO, CANVAS_CALIBRATION, { viewer: id, pxPerMm: css.w / known.widthMm }, DESCRIBE_LIMITS).then(() => true, () => false);
      this.restored.set(id, sent);
      return sent;
    });
    return (await Promise.all(restoring)).includes(true);
  }

  private panel(display: CanvasDescription | null): Size | null {
    const viewer = display && primaryViewer(display), key = viewer && displayKey(viewer);
    return key && this.deps.known(key)?.panel || null;
  }

  /** The operator's word on the primary viewer's panel. */
  setPanel(panel: Size | null): void {
    const viewer = this.display && primaryViewer(this.display), key = viewer && displayKey(viewer);
    if (!key) return;
    this.deps.remember(key, { ...this.deps.known(key), panel: panel ?? undefined });
    this.deps.onChange();
  }

  /** Asks the display first, unless it tells by itself; never rejects. */
  async status(): Promise<CanvasStatus> {
    if (!this.connected) await this.readDisplay();
    else if (!this.watching) await this.describe().catch(() => {});
    const { connected, display, displayFault, delivery, target, targetFault, targetRefusal } = this;
    return { connected, display, displayFault: displayFault && { code: displayFault.code, message: displayFault.message }, panel: this.panel(display), delivery, target, targetFault, targetRefusal };
  }

  /** A server reached only by PUT may still tell its size; an older one does not. */
  private async readDisplay(): Promise<void> {
    let display: CanvasDescription | null = null;
    try {
      if (this.putUrl) display = canvasDescription(await this.deps.getJson(displayUrl(this.putUrl)));
    } catch { /* Unknown size: the delivery tells whether the server answers. */ }
    if (!this.connected) this.display = display;
  }

  // ---- Calibration target ----------------------------------------------------

  async call(command: string, args: unknown, { signal, onAck }: InvokeOptions): Promise<unknown> {
    if (command === "show") {
      const request = this.nextRequest(args as Partial<TargetRequest> | null);
      onAck?.();
      const shown = this.show(request, signal);
      this.showing = shown.catch(() => {});
      return shown;
    }
    onAck?.();
    if (command === "describe") return this.targetState();
    await this.showing;
    this.targetRefusal = null;
    this.release();
    this.deps.onChange();
    return null;
  }

  private nextRequest(args: Partial<TargetRequest> | null | undefined): TargetRequest {
    const request = { ...this.request, revision: (this.request.revision + 1) % REVISIONS, ...args };
    if (!(request.distanceMm > 0)) throw new ConnectorError("invalid_args", "distanceMm must be above 0.");
    if (!Number.isInteger(request.revision) || request.revision < 0 || request.revision >= REVISIONS)
      throw new ConnectorError("invalid_args", `revision must be a whole number from 0 to ${REVISIONS - 1}.`);
    if (!(request.level > 0 && request.level <= 1)) throw new ConnectorError("invalid_args", "level must be above 0 and at most 1.");
    return request;
  }

  /** After a failed show the display goes back to the canvas. */
  private async show(request: TargetRequest, signal: AbortSignal | undefined): Promise<ShownTarget> {
    this.held = true;
    this.target = this.targetFault = this.targetRefusal = null;
    try {
      await this.sending;
      const display = await this.describe(), viewer = primaryViewer(display);
      if (!viewer) throw display.viewers.length
        ? new ConnectorError("not_presented", "Every page of the display is hidden.")
        : new ConnectorError("no_viewer", "No page shows the TeleCanvas.");
      const drawing = drawTarget(viewer, this.panel(display), request);
      if (drawing.fault) throw new ConnectorError(drawing.fault, TARGET_FAULTS[drawing.fault]);
      const { svg, fault: _none, ...shown } = drawing;
      const answer = await this.deps.dispatcher.invoke(TARGET_PROVIDER, CANVAS_SHOW, showArgs(svg, viewer.id), { ...SHOW_LIMITS, signal });
      const { revision, ms } = canvasShown(answer);
      if (!this.held) throw new ConnectorError("target_changed", "The display left meanwhile.");
      this.request = request;
      this.delivery = { route: "show", revision, ms, fault: null };
      this.target = { ...shown, drawing: revision, ms };
      // The watch may already have told of a change since this drawing.
      if (this.display && this.display.revision >= revision) this.look(this.display);
      this.deps.onChange();
      return this.target;
    } catch (error) {
      const { code, message } = connectorError(error);
      if (this.connected && code !== "cancelled") this.targetRefusal = { code, message };
      this.release();
      throw error;
    }
  }

  private async targetState(): Promise<TargetState> {
    if (this.target) await this.describe();
    return { target: this.target, fault: this.targetFault };
  }

  private release(): void {
    if (!this.held) return;
    this.held = false;
    this.target = this.targetFault = null;
    this.refill();
    this.deps.onChange();
  }

  dispose(): void {
    this.watch?.abort();
    clearTimeout(this.retry);
    this.canvas = null;
  }
}
