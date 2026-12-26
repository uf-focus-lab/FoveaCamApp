// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The serial MEMS controller: connection, version handshake, enable with the
// requested profile, bias and log level. Motion goes through the motion node.
// spec: docs/spec/orchestration/controller.md#controller

import { Device, Protocol } from "core/Controller";
import type {
  ControllerState,
  DisarmReason,
  EnableReply,
  Fault,
  FirmwareVersion,
  Grant,
  LogLevel,
  Profile,
} from "core/Controller";
import { SerialPort } from "serialport";
import { REPLY_TIMEOUT_MS } from "./actuation.js";

type PortInfo = Awaited<ReturnType<typeof SerialPort.list>>[number];

/** The profile every enable asks for; the controller grants it or falls back. */
export const REQUESTED_PROFILE: Profile = "lifted";

export type ProfileGrant = {
  profile: Profile | "unknown";
  grant: Grant | "unknown";
};

export const NO_GRANT: ProfileGrant = { profile: "baseline", grant: "notRequested" };

/** Bias volts to the DAC code the controller takes, and back. */
export function biasCode(volts: number): number {
  const { DAC_MAX, DAC_FULL_SCALE_VOLTS } = Protocol.Limits;
  if (!Number.isFinite(volts)) throw new RangeError(`Bias must be finite (got ${volts})`);
  return Math.round((volts / DAC_FULL_SCALE_VOLTS) * DAC_MAX);
}

export function biasVolts(code: number): number {
  const { DAC_MAX, DAC_FULL_SCALE_VOLTS } = Protocol.Limits;
  return (code / DAC_MAX) * DAC_FULL_SCALE_VOLTS;
}

function withDeadline<T>(request: Promise<T>, ms = REPLY_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    request,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Controller did not respond")), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

export class Controller {
  /** First serial port whose fields all match `match` (e.g. vendor/product id). */
  static async match(match: Partial<PortInfo>): Promise<PortInfo | undefined> {
    search: for (const info of await SerialPort.list()) {
      for (const [k, v] of Object.entries(match))
        if (info[k as keyof PortInfo] !== v) continue search;
      return info;
    }
  }

  readonly device: Device;
  readonly ready: Promise<void>;
  readonly port: string;
  readonly serialNumber?: string;
  private _firmware: FirmwareVersion | null = null;
  private _state: ControllerState | null = null;
  private _grant: ProfileGrant = NO_GRANT;
  private _enabled = false;
  private _foundOn = false;
  private enableGeneration = 0;
  private closed = false;
  private readonly disarmListeners = new Set<(reason: DisarmReason | "unknown") => void>();
  private readonly grantListeners = new Set<(grant: ProfileGrant) => void>();
  private readonly stateListeners = new Set<(state: ControllerState) => void>();
  private readonly faultListeners = new Set<(fault: Fault) => void>();
  private readonly logListeners = new Set<(text: string) => void>();
  private readonly disabledListeners = new Set<() => void>();
  private closedListener: ((reason: string) => void) | null = null;

  constructor(info: PortInfo, opts: { logLevel?: LogLevel; device?: Device } = {}) {
    this.port = info.path;
    this.serialNumber = info.serialNumber;
    this.device = opts.device ?? new Device(info.path);
    const device = this.device;
    this.ready = (async () => {
      this._firmware = await withDeadline(device.verifyVersion());
      this._state = await withDeadline(device.state());
      this._enabled = this._foundOn = this._state.enabled;
      device.onState(state => this.applyState(state));
      device.onFault(fault => this.faultListeners.forEach(cb => cb(fault)));
      device.onLog(text => this.logListeners.forEach(cb => cb(text)));
      device.onClosed(reason => this.closedListener?.(reason));
      // A surviving controller can still be enabled within its lease.
      await withDeadline(this.disable());
      await withDeadline(device.setLogLevel(opts.logLevel ?? "INFO"));
    })();
  }

  get connected(): boolean {
    return !this.closed && this.device.connected;
  }

  /** True from the moment ENABLE is sent until a DISABLE is acknowledged; a link lost before then
   *  leaves it so. */
  get enabled(): boolean {
    return this._enabled;
  }

  /** Connecting had to switch the drivers off. */
  get foundOn(): boolean {
    return this._foundOn;
  }

  get firmware(): FirmwareVersion | null {
    return this._firmware;
  }

  get state(): ControllerState | null {
    return this._state;
  }

  /** The profile the last enable was granted, and why. */
  get grant(): ProfileGrant {
    return this._grant;
  }

  get bias(): number {
    return this._state ? biasVolts(this._state.bias) : 0;
  }

  get stats() {
    return this.device.stats;
  }

  /** Runs once if the link drops under us. */
  onClosed(cb: (reason: string) => void): void {
    this.closedListener = cb;
  }

  /** Autonomous disarms (lease, crash, watchdog, fault) with their reason. */
  onDisarmed(cb: (reason: DisarmReason | "unknown") => void): () => void {
    this.disarmListeners.add(cb);
    return () => this.disarmListeners.delete(cb);
  }

  /** Every acknowledged DISABLE and every autonomous disarm. */
  onDisabled(cb: () => void): () => void {
    this.disabledListeners.add(cb);
    return () => this.disabledListeners.delete(cb);
  }

  onGrant(cb: (grant: ProfileGrant) => void): () => void {
    this.grantListeners.add(cb);
    return () => this.grantListeners.delete(cb);
  }

  onState(cb: (state: ControllerState) => void): () => void {
    this.stateListeners.add(cb);
    return () => this.stateListeners.delete(cb);
  }

  onFault(cb: (fault: Fault) => void): () => void {
    this.faultListeners.add(cb);
    return () => this.faultListeners.delete(cb);
  }

  onLog(cb: (text: string) => void): () => void {
    this.logListeners.add(cb);
    return () => this.logListeners.delete(cb);
  }

  private applyState(state: ControllerState): void {
    this._state = state;
    this.stateListeners.forEach(cb => cb(state));
    if (!state.enabled && this._enabled) {
      this._enabled = false;
      this.disarmListeners.forEach(cb => cb(state.disarm));
      this.disabledListeners.forEach(cb => cb());
    }
  }

  private setGrant(reply: EnableReply): void {
    const next = { profile: reply.profile, grant: reply.grant };
    if (next.profile === this._grant.profile && next.grant === this._grant.grant) return;
    this._grant = next;
    this.grantListeners.forEach(cb => cb(next));
  }

  /** Enables with `profile` requested, lifted by default; the reply's grant
   *  is kept. */
  async enable(profile: Profile = REQUESTED_PROFILE): Promise<void> {
    if (!this.connected) throw new Error("Controller not connected");
    const sent = this.device.enable({ profile });
    this._enabled = true;
    const generation = ++this.enableGeneration;
    const reply = await sent;
    if (generation === this.enableGeneration) this.setGrant(reply);
  }

  /** A late DISABLE reply leaves output possibly on when an ENABLE was sent
   *  after that DISABLE. */
  async disable(): Promise<void> {
    if (!this.connected) throw new Error("Controller not connected");
    const generation = this.enableGeneration;
    await this.device.disable();
    if (generation !== this.enableGeneration) return;
    this._enabled = false;
    if (this._state) this._state = { ...this._state, enabled: false };
    this.disabledListeners.forEach(cb => cb());
  }

  /** Volts; only while disabled. Returns the applied volts. */
  async setBias(volts: number): Promise<number> {
    const code = await this.device.setBias(biasCode(volts));
    if (this._state) this._state = { ...this._state, bias: code };
    return biasVolts(code);
  }

  setLogLevel(level: LogLevel): Promise<LogLevel> {
    return this.device.setLogLevel(level);
  }

  /** Closes the port; the device sends a silent ENABLE off first. Idempotent. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this._enabled = false;
    this.disarmListeners.clear();
    this.grantListeners.clear();
    this.stateListeners.clear();
    this.faultListeners.clear();
    this.logListeners.clear();
    this.disabledListeners.clear();
    this.closedListener = null;
    this.device.close();
  }
}

// The controller session owns connect and disconnect; every other orchestrator
// user reads the connected controller here.
let active: Controller | null = null;
export const activeController = (): Controller | null => active;
export const setActiveController = (c: Controller | null): void => {
  active = c;
};
