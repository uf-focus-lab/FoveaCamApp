// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// Which caller alone may change which state paths, for as long as its `claim` call runs.
// spec: docs/spec/orchestration/orchestrator-protocol.md#claims

import { AgentError } from "../lib/agent/types.js";
import type { CallContext, Caller } from "../lib/connector/types.js";

interface Claim { by: Caller; ended(reason: "taken over"): void; progress(value: unknown): void }

const same = (a: Caller, b: Caller) => a.kind === b.kind && a.name === b.name;

export class Claims {
  private readonly holders = new Map<string, Claim>();

  constructor(private readonly changed: (holders: Record<string, string>) => void) {}

  /** Settles once nothing of the claim is left: the operator took it, or the call was cancelled. */
  hold(by: Caller, paths: readonly string[], { signal, progress }: Pick<CallContext, "signal" | "progress">, inForce: unknown): Promise<{ reason: "taken over" }> {
    const taken = paths.find(path => this.holders.has(path));
    if (taken) throw this.fault(taken);
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const claim: Claim = { by, progress, ended: reason => resolve({ reason }) };
      signal.addEventListener("abort", () => {
        for (const [path, holder] of [...this.holders]) if (holder === claim) this.holders.delete(path);
        this.tell();
        reject(signal.reason);
      }, { once: true });
      for (const path of paths) this.holders.set(path, claim);
      this.tell();
      progress(inForce);
    });
  }

  /** Throws when somebody else holds one of `paths`. */
  check(by: Caller, paths: readonly string[]): void {
    const taken = paths.find(path => this.holders.has(path) && !same(this.holders.get(path)!.by, by));
    if (taken) throw this.fault(taken);
  }

  /** Those of `paths` somebody holds. */
  held(paths: readonly string[]): string[] {
    return paths.filter(path => this.holders.has(path));
  }

  /** The operator takes these paths; a claim keeps its others. */
  takeOver(paths: readonly string[]): void {
    const lost = new Map<Claim, string[]>();
    for (const path of paths) {
      const claim = this.holders.get(path);
      if (!claim) continue;
      this.holders.delete(path);
      lost.set(claim, [...lost.get(claim) ?? [], path]);
    }
    if (lost.size) this.tell();
    const left = new Set(this.holders.values());
    for (const [claim, paths] of lost) {
      claim.progress({ lost: paths, by: "operator" });
      if (!left.has(claim)) claim.ended("taken over");
    }
  }

  private fault(path: string): AgentError {
    return new AgentError("refused", `${path} is controlled by ${this.holders.get(path)!.by.name}`, 409);
  }

  private tell(): void {
    this.changed(Object.fromEntries([...this.holders].map(([path, { by }]) => [path, by.name])));
  }
}
