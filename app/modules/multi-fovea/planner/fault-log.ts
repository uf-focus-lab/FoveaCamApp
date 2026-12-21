/** Faults for the orchestrator log: the first of a name at once, later ones
 *  of that name folded into one line per window. */
export class FaultLog {
  private readonly names = new Map<string, { loggedMs: number; unlogged: number }>();

  constructor(
    private readonly write: (line: string) => void,
    private readonly windowMs = 10_000,
    private readonly now: () => number = () => performance.now(),
  ) {}

  note(name: string, count = 1): void {
    if (count <= 0) return;
    const at = this.now();
    const entry = this.names.get(name);
    if (!entry) {
      this.names.set(name, { loggedMs: at, unlogged: 0 });
      this.write(count === 1 ? name : `${name} ×${count}`);
      return;
    }
    entry.unlogged += count;
    this.flush(name, entry, at);
  }

  /** Writes what a window has folded once the window is over. */
  tick(): void {
    const at = this.now();
    for (const [name, entry] of this.names) this.flush(name, entry, at);
  }

  reset(): void {
    this.names.clear();
  }

  private flush(name: string, entry: { loggedMs: number; unlogged: number }, at: number) {
    if (entry.unlogged === 0 || at - entry.loggedMs < this.windowMs) return;
    const seconds = Math.round((at - entry.loggedMs) / 1000);
    this.write(`${name} ×${entry.unlogged} in the last ${seconds} s`);
    entry.loggedMs = at;
    entry.unlogged = 0;
  }
}
