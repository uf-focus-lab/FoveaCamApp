// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { openHelper, type Helper } from "@lib/surface/client";
import type { RawGainInput } from "./raw-gain-kernel";

type Deliver = (rgba: ArrayBuffer, level: number) => void;
type Job = { input: RawGainInput; done: Deliver };

/** One decode in flight; waiting frames are kept per target and served oldest target first. */
export class RawGainPreview {
  private worker?: Helper;
  private current?: Deliver;
  private readonly pending = new Map<string, Job>();

  constructor(private readonly createWorker: () => Helper = () => openHelper("raw-gain")) {}

  submit(key: string, input: RawGainInput, done: Deliver) {
    if (this.current) {
      this.pending.set(key, { input, done });
      return;
    }
    if (!this.worker) {
      this.worker = this.createWorker();
      this.worker.onerror = () => this.close();
      this.worker.onmessage = ({ data }) => {
        const deliver = this.current;
        this.current = undefined;
        const [next] = this.pending;
        if (next) {
          this.pending.delete(next[0]);
          this.submit(next[0], next[1].input, next[1].done);
        }
        deliver?.(data.rgba, data.level);
      };
    }
    this.current = done;
    this.worker.postMessage(input, [input.data]);
  }

  close() {
    this.worker?.terminate();
    this.worker = this.current = undefined;
    this.pending.clear();
  }
}
