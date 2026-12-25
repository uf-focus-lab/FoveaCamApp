// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.

/** Why an app has no pictures to work on, as the title of what it cannot do; null when it has. */
export const notReady = ({ telemetry, status }: { telemetry: { ready: boolean }; status: { readonly error?: string | null } }): string | null =>
  telemetry.ready ? null : status.error || "No camera is streaming";
