// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The one shutdown order for quit and dev relaunch (Electron-free, injected):
// confirm exports → refuse new windows/instances → close windows → release
// hardware alongside a bounded service stop → stand the watchdog down only when
// every instance is proven disarmed, otherwise leave word for the user → finish.
// spec: docs/spec/application/windows.md#quiescence

export type ShutdownKind = "quit" | "relaunch";
export type ShutdownOutcome = "cancelled" | "released" | "unreleased";

export interface ShutdownDeps {
  /** False keeps the app running untouched. */
  confirmExports(): Promise<boolean>;
  begin(next: ShutdownKind): Promise<void>;
  closeWindows(): Promise<void>;
  /** True only when every instance quiesced or its janitor confirmed. */
  releaseHardware(): Promise<boolean>;
  stopServices(): Promise<void>;
  standDownWatchdog(): void;
  /** The hardware was not proven released: leaves word for the user, and never waits for one. */
  leaveUnreleased(): void;
  finish(next: ShutdownKind): void;
  servicesMs?: number;
}

const SERVICES_MS = 3000;

export function createShutdown(d: ShutdownDeps): (next: ShutdownKind) => Promise<ShutdownOutcome> {
  let running: Promise<ShutdownOutcome> | null = null;

  async function run(next: ShutdownKind): Promise<ShutdownOutcome> {
    if (!(await d.confirmExports())) return "cancelled";
    let released = false;
    try {
      await d.begin(next);
      await d.closeWindows();
      const hardware = d.releaseHardware();
      const bound = new Promise<void>((r) => setTimeout(r, d.servicesMs ?? SERVICES_MS).unref?.());
      const services = Promise.race([d.stopServices().catch(() => {}), bound]);
      released = await hardware;
      await services;
    } catch (error) {
      console.error("[shutdown] teardown failed:", error);
      released = false;
    } finally {
      if (released) d.standDownWatchdog();
      else {
        try {
          d.leaveUnreleased();
        } catch (error) {
          console.error("[shutdown] could not leave word of the armed hardware:", error);
        }
      }
      d.finish(next);
    }
    return released ? "released" : "unreleased";
  }

  return (next) => {
    running ??= run(next).then((outcome) => {
      if (outcome === "cancelled") running = null;
      return outcome;
    });
    return running;
  };
}
