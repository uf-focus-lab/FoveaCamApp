// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// The one connected accessory that carries the rig, as every sequence drives it.
// spec: docs/spec/application/calibrate-extrinsic.md#platform-sequences

import { ConnectorError, type SessionConnectors } from "@lib/connector/types";
import type { PlatformAngles, PlatformBox, PlatformReport } from "@lib/platform";
import { DESCRIBE_COMMAND } from "./accessories";

const REPLY_TIMEOUT_MS = 2_000;
const MOVE_LIMITS = { ackMs: 1_000, doneMs: 60_000 };

export interface PlatformLink {
  readonly name: string;
  readonly connected: boolean;
  /** Resolves once it stands there. */
  moveTo(to: PlatformAngles, signal: AbortSignal): Promise<void>;
  /** Null when it names none. */
  limits(signal: AbortSignal): Promise<PlatformBox | null>;
  /** Null when it does not describe itself. */
  describe(signal: AbortSignal): Promise<PlatformReport | null>;
  /** Halts it if it can; never rejects. */
  stop(): Promise<void>;
}

/** Throws `no_platform`, `ambiguous_platform`, or `unavailable` with the platform's reason. */
export function findPlatform(connectors: () => SessionConnectors): PlatformLink {
  const platforms = connectors().peers().filter(p => p.list.some(c => c.name === "moveTo"));
  if (!platforms.length) throw new ConnectorError("no_platform", "No connected accessory offers moveTo.");
  if (platforms.length > 1)
    throw new ConnectorError("ambiguous_platform", `Several accessories offer moveTo: ${platforms.map(p => p.peer).join(", ")}.`);
  const { peer: name, list } = platforms[0]!;
  const reason = list.find(c => c.name === "moveTo")!.unavailable;
  if (reason !== null) throw new ConnectorError("unavailable", `${name}: ${reason}`);
  const offers = (command: string) => list.some(c => c.name === command);
  const link: PlatformLink = {
    name,
    get connected() {
      return connectors().peers().some(p => p.peer === name);
    },
    async moveTo(to, signal) {
      await connectors().invoke(`${name}.moveTo`, to, { ...MOVE_LIMITS, signal });
    },
    async limits(signal) {
      return offers("limits") ? connectors().invoke<PlatformBox>(`${name}.limits`, undefined, { doneMs: REPLY_TIMEOUT_MS, signal }) : null;
    },
    async describe(signal) {
      return offers(DESCRIBE_COMMAND) ? connectors().invoke<PlatformReport>(`${name}.${DESCRIBE_COMMAND}`, undefined, { doneMs: REPLY_TIMEOUT_MS, signal }) : null;
    },
    async stop() {
      if (offers("stop") && link.connected)
        await connectors().invoke(`${name}.stop`, undefined, { doneMs: REPLY_TIMEOUT_MS }).catch(() => {});
    },
  };
  return link;
}
