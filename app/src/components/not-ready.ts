// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.

/** Why an app has no pictures to work on, as the title of what it cannot do; null when it has. */
export const notReady = ({ telemetry, status }: { telemetry: { ready: boolean; /** Of an app that streams one camera of several. */ picked?: boolean }; status: { readonly error?: string | null } }): string | null =>
  telemetry.picked ?? telemetry.ready ? null : status.error || "No camera is streaming";

/** Why a pad or a button that commands the mirrors is off. */
export const waitingForCameras = ({ ready }: { ready: boolean }) => ready ? undefined : "Waiting for the cameras";
