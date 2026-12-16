// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import GainWorker from "./raw-gain.worker.ts?worker&inline";
import type { RawGainInput } from "./raw-gain-kernel";

type Deliver = (rgba: ArrayBuffer, level: number) => void;

export class RawGainPreview {
  private worker?: Worker;
  private current?: Deliver;
  private pending?: { input: RawGainInput; done: Deliver };

  submit(input: RawGainInput, done: Deliver) {
    if (this.current) {
      this.pending = { input, done };
      return;
    }
    if (!this.worker) {
      this.worker = new GainWorker();
      this.worker.onerror = () => this.close();
      this.worker.onmessage = ({ data }) => {
        const deliver = this.current;
        const next = this.pending;
        this.pending = this.current = undefined;
        if (next) this.submit(next.input, next.done);
        deliver?.(data.rgba, data.level);
      };
    }
    this.current = done;
    this.worker.postMessage(input, [input.data]);
  }

  close() {
    this.worker?.terminate();
    this.worker = this.current = this.pending = undefined;
  }
}
