// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// What a window's page can reach. spec: docs/spec/application/windows.md#page-policy
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { PreloadKind, WindowClass } from "@lib/windows";
import { WINDOWS } from "@lib/windows";
import { WINDOW_CLASS_ARG } from "./bridge-access";

export const isolationOf = (kind: WindowClass, preload: Record<PreloadKind, string>): Electron.WebPreferences => ({
  preload: preload[WINDOWS[kind].preload],
  additionalArguments: [WINDOW_CLASS_ARG + kind],
  nodeIntegration: false,
  contextIsolation: true,
  // For the surface worker, which the preload creates; a page can create none.
  nodeIntegrationInWorker: WINDOWS[kind].preload === "renderer",
  sandbox: WINDOWS[kind].sandbox,
});

/** Whether a URL is one of these entry documents. Query and hash are window state. */
export function isEntryURL(rawURL: string, rendererRoot: string, entries: readonly string[], devURL?: string): boolean {
  try {
    const url = new URL(rawURL);
    if (url.username || url.password) return false;
    if (devURL) {
      const base = new URL(devURL);
      return url.origin === base.origin && entries.some(entry => url.pathname === new URL(entry, base).pathname);
    }
    if (url.protocol !== "file:") return false;
    const filename = path.resolve(fileURLToPath(url));
    return entries.some(entry => filename === path.resolve(rendererRoot, entry));
  } catch { return false; }
}

/** A page opens no window, embeds nothing and never leaves its entry. */
export function confine(contents: Electron.WebContents, isOwn: (url: string) => boolean): void {
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  const stay = (event: { preventDefault(): void; url: string }) => {
    if (!isOwn(event.url)) event.preventDefault();
  };
  contents.on("will-frame-navigate", stay);
  contents.on("will-redirect", stay);
  contents.on("will-attach-webview", (event) => event.preventDefault());
}

/** What the interface asks the browser for; reading the clipboard is not in it. */
const PERMISSIONS = new Set(["fullscreen", "clipboard-sanitized-write"]);

/** Permissions of every page, and `file:` as the app's own bundle: nothing else on the disk has a URL. */
export function confineSession(session: Electron.Session, net: Electron.Net, bundle: string): void {
  session.setPermissionRequestHandler((_, permission, decide) => decide(PERMISSIONS.has(permission)));
  session.setPermissionCheckHandler((_, permission) => PERMISSIONS.has(permission));
  session.protocol.handle("file", ({ url }) => {
    const file = path.resolve(fileURLToPath(new URL(url)));
    return file.startsWith(path.resolve(bundle) + path.sep)
      ? net.fetch(pathToFileURL(file).href, { bypassCustomProtocolHandlers: true }).catch(() => new Response(null, { status: 404 }))
      : new Response(null, { status: 403 });
  });
}
