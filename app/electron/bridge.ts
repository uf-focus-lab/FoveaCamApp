// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The renderers' entire main-process surface (contextIsolation), of which each preload
// exposes its window's part (bridge-access.ts) as `foveaBridge`: one table of channels, one of bridge methods. A
// MessagePort cannot cross a bridge call; ports arrive via `window.postMessage`.
// Imports stay type-only: each preload bundle inlines this module.
import type { HardwareAlarm } from "@lib/hardware-alarm";
import type { SaveRunCommit, SaveRunState } from "@lib/save-run";
import type { ConnectorConfig, ConnectorState, Operation } from "../lib/connector/types";
import type { AgentStatus, AgentEnableOptions } from "../lib/agent/types";
import type { OrchestratorDownReport } from "@lib/orchestrator/client";
import type { InstanceExits } from "@lib/orchestrator/instance-exits";
import type { ProbeCamera } from "@lib/orchestrator/probe";
import type { RigStatus } from "@lib/rig-status";
import type { CanvasStatus, TeleCanvasMode, TeleCanvasStatus } from "@lib/telecanvas";
import type { Size } from "@lib/telecanvas-peer";
import type { AvailableUpdate } from "@lib/update-check";
import type { DecoderInspectorLayout } from "@lib/windows";
export type { OrchestratorDownReport };
export type { ProbeCamera };
export type { TeleCanvasMode, TeleCanvasStatus };

/** Bridge method → channel. `FoveaBridge` is derived from these tables and the
 *  channel types below; a window's preload installs its own rows. */
export const bridgeInvokes = {
  getAgentStatus: "agent:status",
  enableAgent: "agent:enable",
  disableAgent: "agent:disable",
  copyAgentConnection: "agent:copy-connection",
  getConnectorState: "connector:state",
  /** Turn the connector on or off, or change its scope, its port or the peers it dials. Remembered. */
  applyConnectorSettings: "connector:apply",
  /** Show or clear the calibration target on the TeleCanvas display. */
  showDisplayTarget: "telecanvas:show-target",
  /** Run a command that takes no arguments, logged as `user`. */
  invokeConnectorCommand: "connector:invoke",
  /** Stop the running command logged as `seq`, whoever started it; rejects if it already ended. */
  cancelConnectorOperation: "connector:cancel",
  /** Dial that peer now instead of waiting for the next try. */
  redialConnectorPeer: "connector:redial",
  /** true = the log so far, then `onConnectorOperations` pushes; false = stop. */
  watchConnectorLog: "connector:watch-log",
  /** Save dialog, then the whole log as JSON lines; false when cancelled. */
  exportConnectorLog: "connector:export-log",
  getTeleCanvasStatus: "telecanvas:get-status",
  /** Asks the display first, so poll it only while it is shown. */
  getCanvasStatus: "telecanvas:get-canvas",
  /** Native resolution of the primary viewer's panel; null = not known. Remembered with that display. */
  setCanvasPanel: "telecanvas:set-panel",
  /** Reset the requesting app window's preferences and reopen it. */
  resetSubApp: "window:reset-sub-app",
  /** Replace this app window and its dead instance with fresh ones. */
  restartApp: "window:restart-app",
  /** One-shot startup instruction issued to a replacement app renderer. */
  consumeLocalPreferenceReset: "window:consume-local-preference-reset",
  /** `path.resolve`, which an isolated renderer cannot reach. */
  resolvePath: "save-path:resolve",
  /** Run directory and counters shared by this app and its capture previews. */
  readSaveRun: "save-run:read",
  commitSaveRun: "save-run:commit",
  pathExists: "fs:exists",
  validateWritablePath: "fs:validate-writable",
  /** Writes under `<userData>/perf-snapshots/` and returns the file path. */
  writePerfSnapshot: "perf-snapshot:write",
  openPerfSnapshotFolder: "perf-snapshot:open-folder",
  /** Only files inside the perf-snapshots folder are revealed. */
  revealPerfSnapshot: "perf-snapshot:reveal",
  /** Show this viewer window's recording in its folder. */
  revealRecording: "viewer:reveal",
  /** Only crash logs and dumps are revealed. */
  revealCrashFile: "crash:reveal",
  /** How app instances ended, across launches. */
  getInstanceExits: "instance-exits:get",
  /** Save dialog for an export; the chosen path, or null when cancelled. */
  showExportSaveDialog: "export:save-dialog",
  /** The probe's current list, null before its first. Subscribe to `onProbeCameras` before awaiting this seed. */
  getProbeCameras: "probe:cameras",
  /** Null before the first. Subscribe to `onRigStatus` before awaiting this seed. */
  getRigStatus: "rig:status",
  /** Subscribe to `onAppSessionActive` before awaiting this seed. */
  getAppSessionActive: "app-session:active",
  /** Read a document and subscribe this window to its changes (`Store.open`). */
  readStore: "store:read",
  /** One-shot read without subscribing (`Store.read`). */
  readStoreOnce: "store:read-once",
  /** Key-level patch; resolves to the merged document. Other subscribers get it pushed. */
  patchStore: "store:patch",
  clearStore: "store:clear",
  listStore: "store:list",
  /** Move a store document to the OS trash, then clear it. */
  trashStoreDoc: "store:trash",
  /** Save dialog, then write `text` as `.json`; false when cancelled. */
  exportJson: "dialog:export-json",
  /** Open dialog; the chosen file's text, or null when cancelled. */
  importJson: "dialog:import-json",
  /** The newer release the last check found, or null. */
  getAvailableUpdate: "update:get",
  /** The standing word that the rig could not be confirmed disarmed. */
  getHardwareAlarm: "hardware:alarm",
  /** Open that release's page in the system browser. */
  openUpdatePage: "update:open",
} as const satisfies Record<string, keyof InvokeChannels>;

export const bridgeSends = {
  connectOrchestrator: "orchestrator:connect",
  /** A profiler pinned to the current app instance. */
  openProfilerWindow: "open-profiler-window",
  openConfigWindow: "window:open-config",
  /** As the menu: a file dialog, then a viewer for each recording chosen. */
  openRecording: "window:open-recording",
  /** This window's whole canvas as inner SVG; main sends the newest one to the display. */
  pushTeleCanvas: "telecanvas:push",
  openTeleCanvasWindow: "window:open-telecanvas",
  /** Under `at`, in this page's pixels, or under the end of its title bar. */
  openConnectorWindow: "window:open-connector",
  /** Open or switch to an app; main enforces exclusivity and the drain. */
  openAppWindow: "window:open-app",
  /** A projection seeded with one serialized pane descriptor. */
  openProjectionWindow: "window:open-projection",
  /** Open or close the app-owned debug window for `session` and `kind`. */
  toggleDebugWindow: "window:toggle-debug",
  /** Open or focus the app-owned debug window (never closes). */
  openDebugWindow: "window:open-debug",
  fitDecoderInspector: "window:fit-decoder-inspector",
  /** Keep this window above all others. */
  setWindowPinned: "window:set-pinned",
  /** Fork this viewer window's playback engine over the file main opened it for; its port arrives as `viewer:port`. */
  spawnViewerEngine: "viewer:spawn",
  /** Arms main's close intercept while this viewer has exports. */
  setViewerExportsActive: "viewer:exports-active",
  /** The user confirmed aborting exports; main closes this window. */
  confirmViewerClose: "viewer:close-confirmed",
} as const satisfies Record<string, keyof SendChannels>;

export const bridgeListens = {
  onAgentStatus: "agent:status",
  onConnectorState: "connector:state",
  /** New and changed operations, in batches; the same `seq` replaces the earlier one. */
  onConnectorOperations: "connector:operations",
  /** Typed report (clean, killed or crash) of this window's instance going down. */
  onOrchestratorDown: "orchestrator:down",
  /** Welcome's live camera list from the enumerate-only probe. */
  onProbeCameras: "probe:cameras",
  /** Welcome's summary of the controller and the calibration of the connected cameras. */
  onRigStatus: "rig:status",
  onTeleCanvasStatus: "telecanvas:status",
  /** The display's connection or its calibration target changed; read `getCanvasStatus` again. */
  onCanvasChanged: "telecanvas:canvas-changed",
  onFullscreenChange: "window:fullscreen",
  /** Ctrl/Cmd-R, rebound from reload. */
  onRecorderTrigger: "recorder:trigger",
  onSaveRunChanged: "save-run:changed",
  onViewerEngineDown: "viewer:engine-down",
  onAppSessionActive: "app-session:active",
  /** Main asks this viewer to confirm aborting its exports before closing. */
  onViewerConfirmClose: "viewer:confirm-close",
  /** Wire-encoded document changes for this window's subscriptions. */
  onStoreChanged: "store:changed",
  onUpdateAvailable: "update:available",
  onHardwareAlarm: "hardware:alarm",
} as const satisfies Record<string, keyof PushChannels>;

type Invokers = {
  [M in keyof typeof bridgeInvokes]: (
    ...args: InvokeChannels[(typeof bridgeInvokes)[M]]["args"]
  ) => Promise<InvokeChannels[(typeof bridgeInvokes)[M]]["ret"]>;
};
type Senders = {
  [M in keyof typeof bridgeSends]: (...args: SendChannels[(typeof bridgeSends)[M]]) => void;
};
type Listeners = {
  [M in keyof typeof bridgeListens]: (
    cb: (...args: PushChannels[(typeof bridgeListens)[M]]) => void,
  ) => () => void;
};
export type FoveaBridge = Invokers & Senders & Listeners;

/** Request→response channels (`ipcRenderer.invoke` ↔ `ipcMain.handle`). */
export interface InvokeChannels {
  "window:reset-sub-app": { args: []; ret: void };
  "window:restart-app": { args: []; ret: void };
  "window:consume-local-preference-reset": { args: []; ret: boolean };
  "agent:status": { args: []; ret: AgentStatus };
  "agent:enable": { args: [AgentEnableOptions]; ret: AgentStatus };
  "agent:disable": { args: []; ret: AgentStatus };
  "agent:copy-connection": { args: []; ret: void };
  "connector:state": { args: []; ret: ConnectorState };
  "connector:apply": { args: [patch: Partial<ConnectorConfig>]; ret: ConnectorState };
  "connector:invoke": { args: [command: string]; ret: unknown };
  "connector:redial": { args: [url: string]; ret: void };
  "connector:cancel": { args: [seq: number]; ret: void };
  "connector:watch-log": { args: [on: boolean]; ret: Operation[] };
  "connector:export-log": { args: []; ret: boolean };
  "save-path:resolve": { args: string[]; ret: string };
  "save-run:read": { args: [base?: string]; ret: SaveRunState };
  "save-run:commit": { args: [change: SaveRunCommit]; ret: SaveRunState };
  "fs:exists": { args: [path: string]; ret: boolean };
  "fs:validate-writable": { args: [path: string]; ret: boolean };
  "perf-snapshot:write": { args: [content: string]; ret: string };
  "perf-snapshot:open-folder": { args: []; ret: string };
  "perf-snapshot:reveal": { args: [file: string]; ret: void };
  "viewer:reveal": { args: []; ret: void };
  "crash:reveal": { args: [file: string]; ret: void };
  "instance-exits:get": { args: []; ret: InstanceExits };
  "telecanvas:get-status": { args: []; ret: TeleCanvasStatus };
  "telecanvas:get-canvas": { args: []; ret: CanvasStatus };
  "telecanvas:show-target": { args: [show: boolean]; ret: void };
  "telecanvas:set-panel": { args: [panel: Size | null]; ret: void };
  "export:save-dialog": { args: [defaultName: string, ext: string]; ret: string | null };
  "probe:cameras": { args: []; ret: ProbeCamera[] | null };
  "rig:status": { args: []; ret: RigStatus | null };
  "app-session:active": { args: []; ret: boolean };
  "store:read": { args: [path: string[], fallback: string]; ret: string };
  "store:read-once": { args: [path: string[], fallback: string]; ret: string };
  "store:patch": { args: [path: string[], ops: string]; ret: string };
  "store:clear": { args: [path: string[]]; ret: void };
  "store:list": { args: [path: string[]]; ret: string[] };
  "store:trash": { args: [path: string[]]; ret: void };
  "dialog:export-json": { args: [defaultName: string, text: string]; ret: boolean };
  "dialog:import-json": { args: []; ret: string | null };
  "hardware:alarm": { args: []; ret: HardwareAlarm | null };
  "update:get": { args: []; ret: AvailableUpdate | null };
  "update:open": { args: []; ret: void };
}

/** Renderer→main signals; value is the argument tuple. */
export interface SendChannels {
  "orchestrator:connect": [];
  "open-profiler-window": [];
  "window:open-config": [];
  "window:open-recording": [];
  "telecanvas:push": [svg: string];
  "window:open-telecanvas": [];
  "window:open-connector": [at?: { x: number; y: number }];
  "window:open-app": [appId: string];
  "window:open-projection": [pane: string];
  "window:toggle-debug": [session: string, kind?: string];
  "window:open-debug": [session: string, kind?: string];
  "window:fit-decoder-inspector": [layout: DecoderInspectorLayout];
  "window:set-pinned": [pinned: boolean];
  "viewer:spawn": [];
  "viewer:exports-active": [active: boolean];
  "viewer:close-confirmed": [];
}

/** Main→renderer pushes; value is the argument tuple. Port handoffs are not here. */
export interface PushChannels {
  "agent:status": [AgentStatus];
  "connector:state": [ConnectorState];
  "connector:operations": [Operation[]];
  "orchestrator:down": [report: OrchestratorDownReport];
  "window:fullscreen": [fullscreen: boolean];
  "recorder:trigger": [];
  "save-run:changed": [state: SaveRunState];
  "viewer:engine-down": [message: string];
  "probe:cameras": [cameras: ProbeCamera[]];
  "rig:status": [status: RigStatus];
  "telecanvas:status": [status: TeleCanvasStatus];
  "telecanvas:canvas-changed": [];
  "app-session:active": [active: boolean];
  "viewer:confirm-close": [];
  "store:changed": [path: string[], value: string];
  "hardware:alarm": [alarm: HardwareAlarm | null];
  "update:available": [update: AvailableUpdate | null];
}
