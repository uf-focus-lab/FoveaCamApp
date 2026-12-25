// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// What a window's page may load and run. spec: docs/spec/application/windows.md#page-policy

/** The policy of one entry HTML. The dev server needs its socket, and its workers' module imports. */
export function contentSecurityPolicy(entry: string, dev: boolean): string {
  const connect = [
    ...(dev ? ["'self'", "ws:"] : []),
    // The preview follows the app's own TeleCanvas server.
    ...(entry === "telecanvas" ? ["ws://127.0.0.1:*"] : []),
  ];
  const sources = {
    "default-src": ["'none'"],
    "script-src": ["'self'"],
    "worker-src": [dev ? "'self'" : "'none'"],
    "style-src": ["'self'", "'unsafe-inline'"],
    "img-src": ["'self'", "data:"],
    "font-src": ["'self'", "data:"],
    "connect-src": connect.length ? connect : ["'none'"],
    "base-uri": ["'none'"],
    "form-action": ["'none'"],
  };
  return Object.entries(sources).map(([directive, list]) => [directive, ...list].join(" ")).join("; ");
}
