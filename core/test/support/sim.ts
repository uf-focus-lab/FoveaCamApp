// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Shared harness for the firmware-in-the-loop core tests: the simulator
// process (test/build/fovea-fw-sim) with its stdout control plane, and the
// small async helpers every test needs.

import assert from "node:assert/strict";
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Holds JavaScript's thread for `ms`. */
export const block = (ms: number) => {
  for (const until = performance.now() + ms; performance.now() < until;);
};

export function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout;
  return Promise.race([
    p.finally(() => clearTimeout(timer)),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms);
      timer.unref();
    }),
  ]);
}

/** Polls `check` until it returns true; throws after `ms`. */
export async function waitUntil(check: () => boolean, ms: number, label: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`${label} timed out after ${ms} ms`);
    await sleep(2);
  }
}

export type Cam = "C" | "L" | "R";

export function simulatorPath(): string {
  const path = process.env.FOVEA_FW_SIM ?? fileURLToPath(new URL("../../../test/build/fovea-fw-sim", import.meta.url));
  if (!existsSync(path)) {
    console.error(`fovea-fw-sim not built at ${path}; run: cmake -S test -B test/build && cmake --build test/build`);
    process.exit(1);
  }
  return path;
}

export class Sim {
  readonly proc: ChildProcessWithoutNullStreams;
  readonly lines: string[] = [];
  private waiters: {
    pred: (line: string) => boolean;
    resolve: (hit: { line: string; index: number }) => void;
  }[] = [];

  constructor(args: string[] = ["--loop-us", "50"], binary = simulatorPath()) {
    this.proc = spawn(binary, args, { stdio: ["pipe", "pipe", "inherit"] });
    createInterface({ input: this.proc.stdout }).on("line", (line) => {
      const index = this.lines.push(line) - 1;
      this.waiters = this.waiters.filter((w) => {
        if (!w.pred(line)) return true;
        w.resolve({ line, index });
        return false;
      });
    });
  }

  /** The pty path the simulator printed first. */
  async pty(): Promise<string> {
    const { line } = await this.waitLine((l) => l.startsWith("pty "), 0, 5000, "sim pty");
    return line.slice(4);
  }

  /** Current end of the log: scope later searches to "after this point". */
  mark(): number {
    return this.lines.length;
  }

  /** First line matching `pred` at or after `from` (waits if not yet seen). */
  waitLine(
    pred: (line: string) => boolean,
    from = 0,
    timeoutMs = 5000,
    label = "sim line",
  ): Promise<{ line: string; index: number }> {
    for (let i = from; i < this.lines.length; i++)
      if (pred(this.lines[i])) return Promise.resolve({ line: this.lines[i], index: i });
    return withTimeout(new Promise((resolve) => this.waiters.push({ pred, resolve })), timeoutMs, label);
  }

  /** Sends a control line and waits for its `ok` echo. */
  async ctl(cmd: string): Promise<void> {
    const from = this.mark();
    this.proc.stdin.write(cmd + "\n");
    await this.waitLine((l) => l === `ok ${cmd}`, from, 5000, `ctl(${cmd})`);
  }

  /** Since last asked, ms: how far the simulated clock was behind the wall clock, and
   *  the longest the system withheld the processor, the simulator's own work not counted. */
  async behind(): Promise<{ worst: number; mean: number; withheld: number }> {
    const from = this.mark();
    this.proc.stdin.write("behind\n");
    const [, worst, mean, withheld] = (await this.waitLine((l) => l.startsWith("behind "), from, 5000, "behind")).line.split(" ");
    return { worst: Number(worst) / 1000, mean: Number(mean) / 1000, withheld: Number(withheld) / 1000 };
  }

  /** Live level of a camera's strobe pin, as the firmware reads it. */
  async strobeLevel(cam: Cam): Promise<number> {
    const from = this.mark();
    this.proc.stdin.write(`read ${cam}\n`);
    const hit = await this.waitLine((l) => l.startsWith(`level ${cam} `), from, 5000, `read ${cam}`);
    return Number(hit.line.split(" ")[2]);
  }

  /** Committed DAC words at or after `from`, in order. */
  dac(from: number): { cs: string; word: string }[] {
    return this.lines
      .slice(from)
      .filter((l) => l.startsWith("dac cs="))
      .map((l) => {
        const [, cs, word] = l.split(" ");
        return { cs: cs.slice(3), word };
      });
  }

  /** Words written on both buses at once (`cs=LR`) at or after `from`. */
  dacLines(from: number, cs = "LR"): string[] {
    return this.dac(from).filter((d) => d.cs === cs).map((d) => d.word);
  }

  /** Values of the value-carrying left-bus words at or after `from`. */
  leftValues(from: number): number[] {
    const out: number[] = [];
    for (const { cs, word } of this.dac(from)) {
      if (!cs.includes("L")) continue;
      const head = parseInt(word.slice(0, 2), 16);
      const cmd = (head >> 3) & 7;
      if ((cmd === 0 || cmd === 2 || cmd === 3) && (head & 7) <= 3) out.push(parseInt(word.slice(2, 6), 16));
    }
    return out;
  }

  /** Freezes or thaws the whole simulated MCU. */
  freeze(): void {
    assert(this.proc.kill("SIGSTOP"), "SIGSTOP sim");
  }
  thaw(): void {
    assert(this.proc.kill("SIGCONT"), "SIGCONT sim");
  }

  async quit(): Promise<number | null> {
    const exited = new Promise<number | null>((resolve) => this.proc.once("exit", (code) => resolve(code)));
    this.proc.stdin.write("quit\n");
    return withTimeout(exited, 5000, "sim exit");
  }
}
