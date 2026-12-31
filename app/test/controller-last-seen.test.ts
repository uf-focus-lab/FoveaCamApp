import { expect, it, vi } from "vitest";
import type { LastSeen } from "@lib/controller-calibration";
import { lastSeenKeeper } from "@orchestrator/sessions/controller";

const valid = { state: "valid", role: null, reason: null } as const;

it("keeps what the controller answered, once for every new state, and nothing before it did", async () => {
  const saveLastSeen = vi.fn(async (_controller: string, _seen: LastSeen) => {});
  const keep = lastSeenKeeper({ saveLastSeen }, () => new Date("2026-12-30T10:00:00Z"));
  await keep("42", "4.3.0", { revision: 0, validity: { state: "unknown", role: null, reason: null } });
  expect(saveLastSeen).not.toHaveBeenCalled();
  await keep("42", "4.3.0", { revision: 7, validity: valid });
  await keep("42", "4.3.0", { revision: 7, validity: valid });
  await keep("42", "4.3.0", { revision: 8, validity: valid });
  expect(saveLastSeen.mock.calls).toEqual([7, 8].map((revision) =>
    ["42", { at: "2026-12-30T10:00:00.000Z", firmware: "4.3.0", revision, calibration: valid }]));
});
