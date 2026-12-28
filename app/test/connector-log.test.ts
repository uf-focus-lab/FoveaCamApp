// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
// The log of every connector call: bounded in entries and in size.

import { describe, expect, it, vi } from "vitest";
import { LOG_CAPACITY, OperationLog, watchLog } from "@lib/connector/log";
import { ConnectorError } from "@lib/connector/types";

describe("the operation log", () => {
  it("clips long command names, error codes and error messages", () => {
    const log = new OperationLog();
    const long = "x".repeat(1_000_000);
    log.start("agent", long, null).fail(new ConnectorError(long, long));
    const [{ command, error }] = log.all();
    for (const text of [command, error!.code, error!.message]) {
      expect(text).toMatch(/^x{1024}… \(1000000 characters\)$/);
    }
  });

  it("measures a logged value in UTF-8 bytes", () => {
    const log = new OperationLog();
    log.start("agent", "a.b", "é".repeat(3000));
    expect(log.all()[0].args).toEqual({ omittedBytes: 6002 });
  });

  it("bounds the log, omits bulky values and pushes one entry per operation", async () => {
    vi.useFakeTimers();
    try {
      const log = new OperationLog();
      const push = vi.fn();
      const stop = watchLog(log, push);
      const first = log.start("agent", "a.b", { bulk: "x".repeat(5000) });
      first.done(1n);
      vi.advanceTimersByTime(100);
      expect(push).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ seq: 1, status: "done", result: { $bigint: "1" }, args: { omittedBytes: 5011 } })]);
      stop();
      for (let i = 0; i < LOG_CAPACITY; i++) log.start("agent", "a.b", null);
      first.fail(new Error("late"));
      expect(log.all()).toHaveLength(LOG_CAPACITY);
      expect(log.all()[0].seq).toBe(2);
      expect(log.toJsonl().split("\n")).toHaveLength(LOG_CAPACITY + 1);
    } finally { vi.useRealTimers(); }
  });
});
