// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// How long the loop may run after a drag lets go.
// spec: docs/spec/application/mirror-link.md#targeting

type Run = { target: number; expired: boolean; timer: ReturnType<typeof setTimeout> };

/** A new target gets a fresh budget; the same target again keeps its deadline. */
export class VergenceDeadline {
  private run: Run | null = null;

  /** `passed` runs at the deadline; its `due` turns false once the deadline is cleared or renewed. */
  constructor(private readonly budgetMs: () => number, private readonly passed: (due: () => boolean) => void) {}

  get expired(): boolean {
    return this.run?.expired ?? false;
  }

  arm(target: number): void {
    if (this.run?.target === target) return;
    this.clear();
    const run: Run = this.run = {
      target,
      expired: false,
      timer: setTimeout(() => {
        run.expired = true;
        this.passed(() => this.run === run);
      }, this.budgetMs()),
    };
  }

  clear(): void {
    if (this.run) clearTimeout(this.run.timer);
    this.run = null;
  }
}
