// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Every state of the calibration target's readout, for the preview page and its tests.

import type { ConnectorState } from "@lib/connector/types";
import { displayFaults, NOTHING_ENTERED, panelPitch, TARGET_KIND, TARGET_PEER, type EnteredPanel, type MeasuredDisplay, type TargetDescription } from "@lib/target-display";
import { NO_CONNECTOR } from "@src/connector/model";

const listening = (scope: "local" | "lan", connected = true): ConnectorState => ({
  ...NO_CONNECTOR, config: { enabled: true, scope, port: 17420 }, activity: connected ? "active" : "idle",
  urls: ["127.0.0.1", ...(scope === "lan" ? ["192.168.1.20"] : [])].map(host => `ws://${host}:17420/connect`),
  peers: connected ? [{ name: TARGET_PEER, kind: TARGET_KIND, address: "192.168.1.44", connectedAt: 0, commands: [] }] : [],
});

const PANEL: MeasuredDisplay = { width: 3840, height: 2160, panelWidth: 3840, panelHeight: 2160, devicePixelRatio: 1, fullscreen: true, exact: true };
const TYPED: EnteredPanel = { size: 27, unit: "in", nativeWidth: 3840 };

function shown(measured: Partial<MeasuredDisplay> = {}, entered: EnteredPanel = TYPED, more: Partial<TargetDescription> = {}): TargetDescription {
  const display = { ...PANEL, ...measured }, { width, height } = display;
  const spec = { width, height, ...panelPitch(display, entered), distanceMm: 1500, revision: 2 };
  return { layout: `${width}x${height}-15-38`, revision: 2, drawn: 3, level: 1, spec, measured: display, entered, faults: displayFaults(spec, display, entered), ...more };
}

export const STATES: Record<string, { connector: ConnectorState; target: TargetDescription | null; failure: string | null }> = {
  "Connector off": { connector: NO_CONNECTOR, target: null, failure: null },
  "Port taken": { connector: { ...NO_CONNECTOR, error: "Port 17420 is already in use" }, target: null, failure: null },
  "No display": { connector: listening("local", false), target: null, failure: null },
  "Asking": { connector: listening("lan"), target: null, failure: null },
  "Shown, panel size typed": { connector: listening("lan"), target: shown(), failure: null },
  "Shown, scale from the baseline": { connector: listening("lan"), target: shown({}, NOTHING_ENTERED, { level: 0.7, revision: 14 }), failure: null },
  "System scaling": { connector: listening("lan"), target: shown({ width: 5120, height: 2880, panelWidth: 5120, panelHeight: 2880, devicePixelRatio: 2 }), failure: null },
  "In a window": { connector: listening("local"), target: shown({ width: 2400, height: 1500, fullscreen: false }), failure: null },
  "Window too small": { connector: listening("local"), target: shown({ width: 400, height: 300, fullscreen: false }, TYPED, { layout: null }), failure: null },
  "No answer": { connector: listening("lan"), target: null, failure: "No acknowledgement within 2000 ms." },
};
