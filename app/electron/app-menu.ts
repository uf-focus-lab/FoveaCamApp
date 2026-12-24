// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The application menu. It has no reload role: Ctrl/Cmd-R is the recorder trigger in
// every window. Settings follows each platform's convention (app menu on macOS, File
// elsewhere).

import { app, Menu } from "electron";
import { APPS, type AppMeta } from "@lib/windows";

export function installAppMenu(actions: {
  isDev: boolean;
  openApp(id: string): void;
  openSettings(): void;
  openConnector(): void;
  openRecording(): void;
  /** Absent in an unpackaged app, which has no releases to compare with. */
  checkForUpdates?(): void;
}): void {
  app.setName("FoveaCam Duo");
  const appItem = (a: AppMeta): Electron.MenuItemConstructorOptions => ({
    label: a.title,
    click: () => actions.openApp(a.id),
  });
  const launchable = APPS.filter((a) => !a.dev || actions.isDev);
  const group = (name: AppMeta["group"]) => launchable.filter((a) => a.group === name).map(appItem);
  const isMac = process.platform === "darwin";
  const settingsItem: Electron.MenuItemConstructorOptions = {
    label: "Settings…",
    accelerator: "CmdOrCtrl+,",
    click: () => actions.openSettings(),
  };
  const { checkForUpdates } = actions;
  const updateItem: Electron.MenuItemConstructorOptions[] = checkForUpdates
    ? [{ label: "Check for Updates…", click: () => checkForUpdates() }]
    : [];
  const template: Electron.MenuItemConstructorOptions[] = [
    ...(isMac
      ? [
          {
            label: app.name,
            submenu: [
              { role: "about" },
              ...updateItem,
              { type: "separator" },
              settingsItem,
              { type: "separator" },
              { role: "services" },
              { type: "separator" },
              { role: "hide" },
              { role: "hideOthers" },
              { role: "unhide" },
              { type: "separator" },
              { role: "quit" },
            ],
          } satisfies Electron.MenuItemConstructorOptions,
        ]
      : []),
    {
      label: "File",
      submenu: [
        { label: "Open Recording…", accelerator: "CmdOrCtrl+O", click: () => actions.openRecording() },
        ...(!isMac ? [{ type: "separator" as const }, settingsItem, ...updateItem] : []),
        { type: "separator" },
        { role: "close", accelerator: "CmdOrCtrl+W" },
      ],
    },
    { role: "editMenu" },
    {
      label: "View",
      submenu: [
        ...(actions.isDev ? [{ role: "toggleDevTools" as const }] : []),
        { role: "togglefullscreen" as const },
      ],
    },
    {
      label: "Apps",
      submenu: [
        ...group("application"),
        { type: "separator" },
        ...group("calibration"),
        { type: "separator" },
        ...group("utility"),
        { label: "Connector", click: () => actions.openConnector() },
      ],
    },
    { role: "windowMenu" },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}
