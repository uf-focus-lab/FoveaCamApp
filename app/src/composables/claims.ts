// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.

import type { Session } from "@lib/orchestrator/client";

export type Claimable = Pick<Session<any>, "status" | "takeOver">;

/** Those of `paths` that peers control now, and who; null when none. */
export function claimsOn({ status }: Pick<Claimable, "status">, paths: readonly string[]): { paths: string[]; title: string } | null {
  const claimed = paths.filter(path => status.claims?.[path]);
  if (!claimed.length) return null;
  return { paths: claimed, title: `Controlled by ${[...new Set(claimed.map(path => status.claims![path]))].join(", ")}` };
}
