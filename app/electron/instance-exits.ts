// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// MAIN's record of how app instances ended (Electron-free). It follows each
// instance's teardown reports, names the exit, logs one line and keeps the counts
// in a file, so a launch adds to the ones before it.
// spec: docs/spec/application/windows.md#exit-history

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ExitOutcome, ExitStep, InstanceExit, InstanceExits } from "@lib/orchestrator/instance-exits";
import type { TeardownCause, TeardownEvent, TeardownStep } from "@lib/orchestrator/instance-messages";

const RECENT = 50;

export interface ExitFacts {
  acked: boolean;
  /** MAIN's deadline ended the process. */
  reaped: boolean;
  code: number | null;
}

interface Trace {
  startedAt: number;
  cause: TeardownCause | null;
  steps: ExitStep[];
  during?: TeardownStep;
  ackedAt?: number;
  reapedAt?: number;
}

export function nameExit(facts: ExitFacts, trace: Pick<Trace, "cause" | "steps"> | undefined): ExitOutcome {
  if (facts.acked) return "acked";
  if (facts.reaped) return "reap-deadline";
  if (!trace?.cause) return "died";
  const outcome = (step: TeardownStep) => trace.steps.find((done) => done.step === step)?.outcome;
  const mirrors = outcome("mirrors");
  if (mirrors && mirrors !== "disarmed") return "mirrors-not-disarmed";
  const cameras = outcome("cameras");
  if (!cameras) return "died-in-teardown";
  if (trace.cause !== "requested") return "cold-exit";
  return cameras === "released" || cameras === "never-held" ? "died-in-teardown" : "cameras-not-released";
}

export class InstanceExitHistory {
  private readonly traces = new Map<string, Trace>();
  private readonly requests = new Map<string, number>();
  private readonly exits: InstanceExits;

  constructor(
    private readonly file: string,
    private readonly now: () => number = Date.now,
    private readonly log: Pick<Console, "log" | "warn"> = console,
  ) {
    this.exits = this.read() ?? {
      ...this.setAside(),
      since: new Date(now()).toISOString(), acked: 0, unacked: 0, outcomes: {}, recent: [],
    };
  }

  snapshot(): InstanceExits {
    return structuredClone(this.exits);
  }

  /** MAIN sent `shutdown`; the first one counts. */
  requested(instance: string): void {
    if (!this.requests.has(instance)) this.requests.set(instance, this.now());
  }

  /** The instance was busy and goes on. */
  refused(instance: string): void {
    this.requests.delete(instance);
  }

  /** MAIN sent SIGTERM. */
  reaped(instance: string): void {
    const trace = this.traces.get(instance);
    if (trace) trace.reapedAt ??= this.now();
  }

  report(instance: string, event: TeardownEvent): void {
    const trace = this.trace(instance);
    if (event.at === "begin") {
      trace.cause = event.cause;
      const asked = this.requests.get(instance);
      if (event.cause === "requested" && asked !== undefined)
        trace.steps.push({ step: "request", outcome: "over", ms: Math.round(this.now() - asked) });
    } else if (event.at === "acking") trace.ackedAt = event.epochMs;
    else if (event.at === "step") trace.during = event.step;
    else {
      const { at: _at, ...step } = event;
      trace.steps.push(step);
      delete trace.during;
    }
  }

  ended(instance: string, app: string, facts: ExitFacts): void {
    const trace = this.traces.get(instance) ?? (this.requests.has(instance) ? this.trace(instance) : undefined);
    this.traces.delete(instance);
    this.requests.delete(instance);
    if (trace?.ackedAt !== undefined && trace.reapedAt !== undefined)
      trace.steps.push(
        { step: "reap", outcome: "over", ms: Math.round(trace.reapedAt - trace.ackedAt) },
        { step: "exit", outcome: "over", ms: Math.round(this.now() - trace.reapedAt) },
      );
    const exit: InstanceExit = {
      at: new Date(this.now()).toISOString(),
      instance,
      app,
      outcome: nameExit(facts, trace),
      code: facts.code,
      cause: trace?.cause ?? null,
      steps: trace?.steps ?? [],
      ...(trace?.during ? { during: trace.during } : {}),
      ...(trace ? { ms: Math.round(this.now() - trace.startedAt) } : {}),
    };
    if (facts.acked) this.exits.acked++;
    else this.exits.unacked++;
    this.exits.outcomes[exit.outcome] = (this.exits.outcomes[exit.outcome] ?? 0) + 1;
    this.exits.recent = [...this.exits.recent, exit].slice(-RECENT);
    if (facts.acked) this.log.log(exitLine(exit));
    else this.log.warn(exitLine(exit));
    this.write();
  }

  /** The janitor that followed this instance's exit ended. */
  swept(instance: string, ok: boolean): void {
    const exit = this.exits.recent.findLast((past) => past.instance === instance);
    if (!exit) return;
    exit.swept = ok;
    this.write();
  }

  private trace(instance: string): Trace {
    let trace = this.traces.get(instance);
    if (!trace) this.traces.set(instance, (trace = { startedAt: this.requests.get(instance) ?? this.now(), cause: null, steps: [] }));
    return trace;
  }

  private read(): InstanceExits | null {
    try {
      const exits = JSON.parse(readFileSync(this.file, "utf8")) as InstanceExits;
      return typeof exits.acked === "number" && typeof exits.unacked === "number" &&
        exits.outcomes !== null && typeof exits.outcomes === "object" && Array.isArray(exits.recent) ? exits : null;
    } catch {
      return null;
    }
  }

  /** Keep a file that exists but does not read, so its counts are not lost. */
  private setAside(): { setAside?: string } {
    if (!existsSync(this.file)) return {};
    const kept = `${this.file}.unreadable-${this.now()}`;
    try {
      renameSync(this.file, kept);
    } catch (error) {
      this.log.warn("[teardown] could not keep the unreadable exit history:", error);
      return {};
    }
    this.log.warn(`[teardown] the exit history was unreadable; kept as ${kept}`);
    return { setAside: kept };
  }

  private write(): void {
    try {
      mkdirSync(path.dirname(this.file), { recursive: true });
      const next = `${this.file}.tmp`;
      writeFileSync(next, JSON.stringify(this.exits, null, 2));
      renameSync(next, this.file);
    } catch (error) {
      this.log.warn("[teardown] could not save the exit history:", error);
    }
  }
}

export function exitLine(exit: InstanceExit): string {
  const steps = exit.steps.map(({ step, outcome, ms, detail }) => `${step}${outcome === "over" ? "" : ` ${outcome}`} ${ms} ms${detail ? ` (${detail})` : ""}`);
  if (exit.during) steps.push(`${exit.during} unfinished`);
  const took = exit.ms === undefined ? "" : ` after ${exit.ms} ms`;
  return `[teardown] ${exit.instance} (${exit.app}): ${exit.outcome}${took}, code ${exit.code}${steps.length ? `; ${steps.join(", ")}` : ""}`;
}
