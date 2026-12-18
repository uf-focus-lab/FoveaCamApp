// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// A protocol 4.2.0 controller on a pty, played by a worker thread.

import { closeSync } from "node:fs";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { __serialTestPty } from "core/Controller";

export interface Received {
  atMs: number;
  method: number;
  prop: number;
  seq: number;
  payload: number[];
}

export interface Snapshot {
  enabled: boolean;
  disarm: number;
  bias: number;
  received: Received[];
  pushes: { atMs: number; disarm: number }[];
  leaseAgeMs: number;
}

export class FakeController {
  readonly path: string;
  private readonly fd: number;
  private readonly worker: Worker;

  private constructor(fd: number, path: string, worker: Worker) {
    this.fd = fd;
    this.path = path;
    this.worker = worker;
  }

  static async start(options: { leaseMs?: number; version?: number[] } = {}): Promise<FakeController> {
    const pty = __serialTestPty();
    const worker = new Worker(new URL("./fake-controller-worker.ts", import.meta.url), {
      workerData: { fd: pty.fd, leaseMs: options.leaseMs ?? 3000, version: options.version ?? [4, 2, 0] },
    });
    await once(worker, "message");
    return new FakeController(pty.fd, pty.path, worker);
  }

  async query(): Promise<Snapshot> {
    const reply = once(this.worker, "message");
    this.worker.postMessage({ cmd: "query" });
    const [snapshot] = await reply;
    return snapshot as Snapshot;
  }

  write(bytes: Buffer): void {
    this.worker.postMessage({ cmd: "write", bytes: [...bytes] });
  }

  async stop(): Promise<void> {
    const exited = once(this.worker, "exit");
    this.worker.postMessage({ cmd: "quit" });
    await exited;
    closeSync(this.fd);
  }
}
