// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
import path from "node:path";
import { app } from "electron";
import { existsSync } from "node:fs";

export function resolveAsset(...segments: string[]) {
  const base = app.isPackaged
    ? // .../FoveaCam.app/Contents/Resources
      process.resourcesPath
    : // Electron app root (.../app/), including when launched from another cwd.
      path.join(app.getAppPath(), "assets");
  return path.join(base, ...segments);
}

export function getIcon(name: string) {
  // BrowserWindow uses PNG on Linux/macOS and a native multi-size ICO on Windows.
  const fileName = name === "icon.ico" && process.platform !== "win32"
    ? "icon.png"
    : name;
  const iconPath = app.isPackaged
    ? resolveAsset("icons", fileName)
    : resolveAsset(fileName);
  if (!existsSync(iconPath)) {
    console.warn("Icon not found:", iconPath);
  }
  return iconPath;
}
