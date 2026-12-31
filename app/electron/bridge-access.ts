// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Which window may call what: a window can call only what its own UI needs, and main
// checks the caller, not the page. The preload installs a window's own methods; main
// refuses every other channel by name, whatever the page sends.
// spec: docs/spec/application/windows.md#bridge
import type { WindowClass } from "@lib/windows";
import { bridgeInvokes, bridgeListens, bridgeSends, type FoveaBridge } from "./bridge";

/** Preload argument that carries the window's class. */
export const WINDOW_CLASS_ARG = "--fovea-window=";

type Method = keyof FoveaBridge;

const TITLE_BAR = [
  "onFullscreenChange",
  "getAvailableUpdate", "openUpdatePage", "onUpdateAvailable",
  "getHardwareAlarm", "onHardwareAlarm",
  "getConnectorState", "onConnectorState", "openConnectorWindow",
] as const satisfies Method[];
const STORE = ["readStore", "readStoreOnce", "patchStore", "onStoreChanged"] as const satisfies Method[];
const SESSIONS = ["connectOrchestrator", "onOrchestratorDown", "writePerfSnapshot"] as const satisfies Method[];
const CRASH = ["restartApp", "revealCrashFile"] as const satisfies Method[];
const SAVING = [
  "readSaveRun", "commitSaveRun", "onSaveRunChanged", "resolvePath", "pathExists", "validateWritablePath",
] as const satisfies Method[];
const DISPLAY = [
  "getTeleCanvasStatus", "onTeleCanvasStatus", "getCanvasStatus", "onCanvasChanged", "setCanvasPanel", "showDisplayTarget",
] as const satisfies Method[];

export const WINDOW_METHODS: Record<WindowClass, readonly Method[]> = {
  welcome: [...TITLE_BAR, ...STORE, "openConfigWindow", "openRecording", "openAppWindow", "getProbeCameras", "onProbeCameras", "getRigStatus", "onRigStatus"],
  app: [
    ...TITLE_BAR, ...STORE, ...SESSIONS, ...CRASH, ...SAVING, ...DISPLAY,
    "resetSubApp", "consumeLocalPreferenceReset", "onRecorderTrigger", "pushTeleCanvas",
    "openProfilerWindow", "openTeleCanvasWindow", "toggleDebugWindow", "openDebugWindow", "openProjectionWindow",
  ],
  debug: [
    ...TITLE_BAR, ...STORE, ...SESSIONS, ...CRASH, ...SAVING,
    "openAppWindow", "openDebugWindow", "openProjectionWindow", "fitDecoderInspector", "showExportSaveDialog",
  ],
  projection: [...TITLE_BAR, ...STORE, ...SESSIONS, "openProjectionWindow"],
  profiler: [
    ...TITLE_BAR, ...STORE, ...SESSIONS,
    "openPerfSnapshotFolder", "revealPerfSnapshot", "getInstanceExits", "setWindowPinned",
  ],
  viewer: [
    ...TITLE_BAR, ...STORE,
    "spawnViewerEngine", "onViewerEngineDown", "setViewerExportsActive", "onViewerConfirmClose", "confirmViewerClose",
    "getAppSessionActive", "onAppSessionActive", "revealRecording", "showExportSaveDialog", "openProjectionWindow",
  ],
  config: [
    ...TITLE_BAR, ...STORE, ...SESSIONS, ...DISPLAY,
    "clearStore", "listStore", "trashStoreDoc", "exportJson", "importJson", "validateWritablePath",
    "getProbeCameras", "onProbeCameras",
  ],
  // Shows markup from other machines: it can look at its server and at nothing else.
  telecanvas: ["onFullscreenChange", "getTeleCanvasStatus", "onTeleCanvasStatus", "openConfigWindow"],
  connector: [
    ...TITLE_BAR,
    "applyConnectorSettings", "invokeConnectorCommand", "cancelConnectorOperation", "redialConnectorPeer",
    "watchConnectorLog", "onConnectorOperations", "exportConnectorLog",
    "getAgentStatus", "onAgentStatus", "enableAgent", "disableAgent", "copyAgentConnection", "setWindowPinned",
  ],
};

const calls: Record<string, string> = { ...bridgeInvokes, ...bridgeSends };
const pushes: Record<string, string> = bridgeListens;
const channelsOf = (table: Record<string, string>) =>
  new Map(Object.entries(WINDOW_METHODS).map(([kind, methods]) => [kind, new Set(methods.map((method) => table[method]))]));
const callable = channelsOf(calls);
const pushable = channelsOf(pushes);

/** May a window of this class call this channel? An unknown window may call none. */
export const mayCall = (kind: WindowClass | undefined, channel: string): boolean => !!kind && callable.get(kind)!.has(channel);
export const mayHear = (kind: WindowClass | undefined, channel: string): boolean => !!kind && pushable.get(kind)!.has(channel);
