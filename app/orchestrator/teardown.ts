// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// How an instance ends: disarm the mirrors, drain the camera-owning sessions,
// close the cameras, each step timed and reported to MAIN with a named outcome.
// spec: docs/spec/application/windows.md#quiescence

import {
  SAFE_OUTCOMES as SAFE,
  type InstanceToMain,
  type StepOutcome,
  type TeardownCause,
  type TeardownStep,
} from "../lib/orchestrator/instance-messages.js";

/** A recording may take this long to finalize once the mirrors are safe. */
export const FINALIZE_DRAIN_MS = 30_000;
export const DRAIN_MS = 1_500;
export const RELEASE_MS = 1_000;

export interface DrainableSession {
  readonly name: string;
  busyReason(): string | null;
  releaseResources(): void;
  drained(): Promise<unknown>;
}

export interface TeardownDeps {
  /** True only for an acknowledged disable, or nothing armed. */
  disarm(): Promise<boolean>;
  sessions(): readonly DrainableSession[];
  /** Runs once every session drained. */
  afterDrain(): unknown;
  /** No session that drains waits for a camera to open. */
  stopOpening(): void;
  camerasGranted(): boolean;
  closeCameras(): Promise<unknown>;
  post(message: InstanceToMain): void;
  /** End the process at once, without an ack. */
  die(): void;
  log?: Pick<Console, "log" | "error">;
  now?: () => number;
}

type StepResult = { outcome: StepOutcome; detail?: string };

const TIMED_OUT = Symbol("timed out");

async function within<T>(work: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<typeof TIMED_OUT>((resolve) => { timer = setTimeout(() => resolve(TIMED_OUT), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function createTeardown(deps: TeardownDeps) {
  const log = deps.log ?? console;
  const now = deps.now ?? (() => performance.now());
  let cause: TeardownCause | null = null;
  let current: TeardownStep | null = null;
  let ackedAt: number | null = null;

  /** MAIN may already be gone; the teardown goes on. */
  function tell(message: InstanceToMain): void {
    try {
      deps.post(message);
    } catch {
      /* the log line still says it */
    }
  }

  async function step(name: TeardownStep, run: () => Promise<StepResult>): Promise<StepResult> {
    current = name;
    tell({ type: "teardown", event: { at: "step", step: name } });
    const started = now();
    const result = await run().catch((error): StepResult => ({ outcome: "failed", detail: String(error) }));
    const ms = Math.round(now() - started);
    current = null;
    tell({ type: "teardown", event: { at: "done", step: name, ms, ...result } });
    const line = `[teardown] ${describe(name, result)} ${ms} ms`;
    if (SAFE.has(result.outcome)) log.log(line);
    else log.error(line);
    return result;
  }

  /** A stretch that only takes time. */
  function passed(name: TeardownStep, took: number): void {
    const ms = Math.round(took);
    tell({ type: "teardown", event: { at: "done", step: name, outcome: "over", ms } });
    log.log(`[teardown] ${name} ${ms} ms`);
  }

  const describe = (name: TeardownStep, { outcome, detail }: StepResult): string =>
    `${name} ${outcome}${detail ? ` (${detail})` : ""}`;

  async function drain(budgetMs: number): Promise<StepResult> {
    const sessions = deps.sessions();
    const waiting = new Set(sessions.map((session) => session.name));
    const refused: string[] = [];
    for (const session of sessions) {
      try {
        session.releaseResources();
      } catch (error) {
        refused.push(`${session.name}: ${error}`);
      }
    }
    const all = Promise.all(sessions.map((session) => session.drained().then(() => waiting.delete(session.name))));
    const result = await within(all.then(() => deps.afterDrain()), budgetMs);
    if (result === TIMED_OUT)
      return { outcome: "timed-out", detail: `after ${budgetMs} ms, waiting for ${[...waiting].join(", ") || "the checker spool"}` };
    return refused.length ? { outcome: "failed", detail: refused.join(", ") } : { outcome: "drained" };
  }

  async function releaseCameras(): Promise<StepResult> {
    if (!deps.camerasGranted()) return { outcome: "never-held" };
    return (await within(deps.closeCameras(), RELEASE_MS)) === TIMED_OUT
      ? { outcome: "timed-out", detail: `after ${RELEASE_MS} ms` }
      : { outcome: "released" };
  }

  function busy(session: DrainableSession): boolean {
    try {
      return session.busyReason() !== null;
    } catch (error) {
      log.error(`[teardown] ${session.name} could not say whether it is busy:`, error);
      return false;
    }
  }

  /** Only the first call runs; what follows depends on its cause alone. A
   *  teardown that does not ack ends the process, whatever failed in it. */
  async function run(why: TeardownCause): Promise<void> {
    if (cause) return;
    cause = why;
    try {
      await conduct(why);
    } catch (error) {
      log.error("[teardown] failed:", error);
    } finally {
      if (ackedAt === null) deps.die();
    }
  }

  /** A switch asks before it ends the app: while a session is busy it is told so, and nothing is touched. */
  function runUnlessBusy(): void {
    for (const session of cause ? [] : deps.sessions()) {
      let reason: string | null;
      try {
        reason = session.busyReason();
      } catch (error) {
        reason = String(error);
      }
      if (reason !== null) return tell({ type: "busy", reason: `${session.name}: ${reason}` });
    }
    void run("requested");
  }

  async function conduct(why: TeardownCause): Promise<void> {
    const started = now();
    tell({ type: "teardown", event: { at: "begin", cause: why } });

    const mirrors = await step("mirrors", async () => ({ outcome: (await deps.disarm()) ? "disarmed" : "not-disarmed" }));
    const finalizing = mirrors.outcome === "disarmed" && deps.sessions().some(busy);
    if (finalizing) tell({ type: "finalizing" });
    deps.stopOpening();
    const sessions = await step("sessions", () => drain(finalizing ? FINALIZE_DRAIN_MS : DRAIN_MS));
    const cameras = await step("cameras", releaseCameras);

    const total = `${Math.round(now() - started)} ms`;
    if (why !== "requested") {
      log.error(`[teardown] cold exit (${why}) after ${total}: never acked by design, MAIN's janitor sweeps`);
      return;
    }
    const unsafe = [describe("mirrors", mirrors), describe("cameras", cameras)]
      .filter((_, i) => !SAFE.has([mirrors, cameras][i]!.outcome));
    if (unsafe.length) {
      log.error(`[teardown] not acked after ${total}: ${unsafe.join("; ")}`);
      return;
    }
    // MAIN reaps this process once it has the ack.
    tell({ type: "quiesced" });
    ackedAt = now();
    log.log(`[teardown] acked after ${total}${SAFE.has(sessions.outcome) ? "" : `, ${describe("sessions", sessions)}`}`);
  }

  return {
    run,
    runUnlessBusy,
    get running(): boolean {
      return cause !== null;
    },
    /** MAIN's reap reached a teardown; `dispose` is the last work of the process. */
    reaped(dispose: () => void = () => {}): void {
      if (ackedAt === null) {
        log.error(`[teardown] not acked: terminated during ${current ?? "teardown"}`);
        return dispose();
      }
      const from = now();
      passed("reap", from - ackedAt);
      dispose();
      passed("dispose", now() - from);
      tell({ type: "teardown", event: { at: "exiting", epochMs: Date.now() } });
    },
  };
}
