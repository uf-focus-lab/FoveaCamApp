import { expect, it } from "vitest";
import { FaultLog } from "@modules/multi-fovea/planner/fault-log";

it("logs a fault's first occurrence at once and folds the rest into one line per window", () => {
  const lines: string[] = [];
  let now = 0;
  const log = new FaultLog(line => lines.push(line), 10_000, () => now);
  log.note("underrun");
  log.note("underrun");
  log.note("lateSplice", 3);
  log.note("restart", 0);
  now = 5_000;
  log.note("underrun");
  log.tick();
  expect(lines).toEqual(["underrun", "lateSplice ×3"]);
  now = 10_000;
  log.tick();
  expect(lines).toEqual(["underrun", "lateSplice ×3", "underrun ×2 in the last 10 s"]);
  now = 30_000;
  log.tick();
  expect(lines).toHaveLength(3);
  log.note("underrun");
  expect(lines.at(-1)).toBe("underrun ×1 in the last 20 s");
  log.reset();
  log.note("underrun");
  expect(lines.at(-1)).toBe("underrun");
});
