// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.

type Row = Record<string, unknown>;
export type VisitInterval = { startNs: bigint; endNs: bigint; disabled?: boolean };

function ns(value: unknown): bigint | undefined {
  return typeof value === "string" && /^\d+$/.test(value) ? BigInt(value) : undefined;
}

export class VisitLifetime {
  private readonly snapshots: { row: Row; targets: Map<string, Row> }[] = [];
  private clockOffset?: bigint;

  add(row: Row): void {
    if (row.kind === "recorded") {
      // Legacy journals only stamp receipt in the Node clock domain. Use the
      // lowest write-notice delay to estimate the offset to the recorder clock.
      const received = ns(row.receivedNs);
      const log = ns(row.logTimeNs);
      if (received !== undefined && log !== undefined) {
        const offset = received - log;
        if (this.clockOffset === undefined || offset < this.clockOffset) this.clockOffset = offset;
      }
      return;
    }
    if (!Array.isArray(row.targets) || !row.targets.every(
      (target): target is Row => !!target && typeof target === "object" && typeof target.id === "string",
    )) return;
    this.snapshots.push({ row, targets: new Map(row.targets.map(target => [target.id as string, target])) });
  }

  intervals(targetId: string, eye: string, start: bigint, end: bigint): VisitInterval[] | undefined {
    let state: boolean | undefined;
    let since = start;
    let seen = false;
    let found = false;
    let prior = start;
    const result: VisitInterval[] = [];
    for (const { row, targets } of this.snapshots) {
      const received = ns(row.receivedNs);
      const explicit = ns(row.logTimeNs);
      const calibrated = received === undefined ? undefined : received - (this.clockOffset ?? 0n);
      // An untimed initial checkpoint still defines the opening roster.
      const at = explicit ?? (row.kind === "checkpoint" && !seen ? start : calibrated);
      if (at === undefined) return undefined;
      if (at > end) continue;
      const time = at < start ? start : at;
      if (time < prior) return undefined;
      prior = time;
      seen = true;
      const target = targets.get(targetId);
      if (target) found = true;
      const disabled = target === undefined ? undefined : target.enabled === false ||
        (target.eyes === "L" && eye === "right") || (target.eyes === "R" && eye === "left");
      if (disabled === state) continue;
      if (state !== undefined && time > since) result.push({ startNs: since, endNs: time, disabled: state });
      state = disabled;
      since = time;
    }
    if (state !== undefined) result.push({ startNs: since, endNs: end + 1n, disabled: state });
    return found && result.length ? result : undefined;
  }
}
