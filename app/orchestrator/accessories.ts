// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// What the connected accessories say about themselves when a capture or a recording starts.
// spec: docs/spec/orchestration/capture-recording.md#accessories

import { connectorError, type SessionConnectors } from "../lib/connector/types.js";
import type { Serializable } from "../lib/orchestrator/protocol.js";
import { hostNowNs } from "./time-align.js";

export const DESCRIBE_COMMAND = "describe";
/** To acknowledge and to answer together: half each. */
export const DESCRIBE_TIMEOUT_MS = 500;
const DESCRIBE_LIMITS = { ackMs: DESCRIBE_TIMEOUT_MS / 2, doneMs: DESCRIBE_TIMEOUT_MS / 2 };

export type AccessoryAnswer = { answer: Serializable } | { fault: { code: string; message: string } };

export type AccessoryReport = {
  /** Epoch ms, and host steady ns on the axis of the frame timestamps. */
  requestedAt: number;
  requestedAtSteadyNs: string;
  /** Keyed by accessory name. */
  peers: { [accessory: string]: AccessoryAnswer };
};

/** Ask every accessory that offers `describe`; null when none does. Never rejects. */
export async function askAccessories(connectors: SessionConnectors): Promise<AccessoryReport | null> {
  const names = connectors.peers().filter(p => p.list.some(c => c.name === DESCRIBE_COMMAND)).map(p => p.peer);
  if (!names.length) return null;
  const asked = { requestedAt: Date.now(), requestedAtSteadyNs: hostNowNs().toString() };
  const answers = await Promise.all(names.map(async (name): Promise<[string, AccessoryAnswer]> => {
    try {
      return [name, { answer: await connectors.invoke<Serializable>(`${name}.${DESCRIBE_COMMAND}`, undefined, DESCRIBE_LIMITS) }];
    } catch (error) {
      const { code, message } = connectorError(error);
      return [name, { fault: { code, message } }];
    }
  }));
  return { ...asked, peers: Object.fromEntries(answers) };
}

/** The `accessories` resource of a capture. */
export type CaptureAccessories = {
  indexed: boolean;
  document: {
    version: 1;
    mode: "shot" | "preview" | "inspection";
    tag: number | null;
    /** The caller's words, verbatim. */
    note: string | null;
  } & Partial<AccessoryReport>;
};

/** Asked when the capture is requested; null when there is neither an answer nor a note. */
export async function captureAccessories(
  connectors: SessionConnectors,
  mode: CaptureAccessories["document"]["mode"],
  { tag, note }: { tag?: number; note?: string } = {},
): Promise<CaptureAccessories | null> {
  const report = await askAccessories(connectors);
  if (!report && note === undefined) return null;
  return {
    indexed: tag !== undefined,
    document: { version: 1, mode, tag: tag ?? null, note: note ?? null, ...report },
  };
}
