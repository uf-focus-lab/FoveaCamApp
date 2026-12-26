// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// How each vision kernel's results cross the worker port, shared by the worker
// and its host. The kernel factories stay in the worker bundle.

import { createCheckerPacker, createCheckerUnpacker } from "@lib/checker-transport.js";
import { createDecoderResultPacker, createDecoderResultUnpacker } from "@lib/decoder-transport.js";

type Values = Record<string, unknown>;

export type KernelTransport = {
  /** Each result waits for the host's ack (two in flight with the ordered pump). */
  credited?: true;
  /** Ordered pixel ingress when the single input fits a pixel lease. */
  pump?: "ordered";
  /** Per-port result codec; the unpacker throws when it needs a full value. */
  codec?: {
    packer(): (values: Values, transfer?: ArrayBuffer[]) => Values;
    unpacker(): (values: Values) => Values;
  };
  /** Keep each role's last decoded frame for `captureCheckerFrame`. */
  retainFrames?: true;
};

const TRANSPORTS: Record<string, KernelTransport> = {
  ring: {
    credited: true,
    pump: "ordered",
    codec: { packer: createDecoderResultPacker, unpacker: createDecoderResultUnpacker },
  },
  "mirror-checker": {
    credited: true,
    retainFrames: true,
    codec: { packer: createCheckerPacker, unpacker: createCheckerUnpacker },
  },
};

export const kernelTransport = (kind: unknown): KernelTransport => TRANSPORTS[String(kind)] ?? {};
