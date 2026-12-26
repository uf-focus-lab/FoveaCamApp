import { expect, it } from "vitest";
import { BACKLOG_BYTES, backlogWatch } from "@lib/serial-backlog";

it("a queue that empties again is no backlog; one that is large or keeps growing is", () => {
  const seen = (...queued: (number | null)[]) => { const watch = backlogWatch(); return queued.map(watch); };
  expect(seen(0, 300, 0, 300, 200)).toEqual([false, false, false, false, false]);
  expect(seen(0, 100, 200, 300, 0)).toEqual([false, false, true, true, false]);
  expect(seen(BACKLOG_BYTES + 1, 0, null)).toEqual([true, false, false]);
});
