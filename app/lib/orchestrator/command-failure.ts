// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// Which errors the window's error tray already shows, so that none is shown twice or not at all.
import { onMounted, onUnmounted } from "vue";

const reported = new WeakSet<Error>();
let trays = 0;

/** What a command rejected with, once its client has reported it. */
export const markReported = (error: unknown): void => { if (error instanceof Error) reported.add(error); };
/** The error tray says that the reports of this window are shown while it is mounted. */
export function showsReports(): void {
  onMounted(() => { trays++; });
  onUnmounted(() => { trays--; });
}
export const inTray = (error: unknown): boolean => trays > 0 && error instanceof Error && reported.has(error);
