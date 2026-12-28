// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// spec: docs/spec/orchestration/sessions.md#visit

import type { WindowClass } from "@lib/windows";

export type PageLoss = "render-process-gone" | "did-fail-load";
/** Chromium's ERR_ABORTED: a navigation replaced by another, a reload among them. */
const ABORTED = -3;

/** Whether what happened to a window's page leaves its visit without a live one. */
export function endsVisit(window: WindowClass, event: PageLoss, isMainFrame = true, errorCode = 0): boolean {
  if (window !== "app") return false;
  return event === "render-process-gone" || (isMainFrame && errorCode !== ABORTED);
}
