// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The WebSocket address of a peer the app dials, from what the operator typed.
// spec: docs/spec/orchestration/connector.md#dial

import { CONNECTOR_PATH } from "./types.js";

/** `tv:8100`, `http://tv:8100/` and `ws://tv:8100/connect` name the same peer. Throws a `TypeError` with the reason. */
export function dialUrl(text: string): string {
  const typed = text.trim();
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(typed) ? typed : `ws://${typed}`);
  } catch {
    throw new TypeError(`${typed || "An empty text"} is not an address.`);
  }
  if (url.username || url.password) throw new TypeError("An address cannot carry a user name or password.");
  const web = url.protocol === "http:" || url.protocol === "https:";
  if (!web && url.protocol !== "ws:" && url.protocol !== "wss:") throw new TypeError(`${url.protocol} is not http, https, ws or wss.`);
  const path = url.pathname.replace(/\/+$/, "");
  const wire = new URL(`${url.protocol.replace("http", "ws")}//${url.host}`);
  wire.pathname = path === "" || web && !path.endsWith(CONNECTOR_PATH) ? path + CONNECTOR_PATH : path;
  return wire.href;
}
