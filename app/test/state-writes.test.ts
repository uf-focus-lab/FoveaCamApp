// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { describe, expect, it, vi } from "vitest";
import { assignment, stateWriter } from "@lib/orchestrator/state-writes";

describe("what an assignment sends", () => {
  const defaults = { verge: 0, target: null, tuning: { pan: 1, window: [0, 1], eyes: { L: { view: "off" }, R: { view: "off" } } } };
  const sends = (key: keyof typeof defaults, shown: unknown, value: unknown) => assignment(defaults[key], key, shown, value);

  it("a single value always, so that clicking Verge where it stands still ends a halt", () => {
    expect(sends("verge", 0, 0)).toEqual({ verge: 0 });
    expect(sends("target", { x: 1, y: 2 }, { x: 1, y: 2 })).toEqual({ target: { x: 1, y: 2 } });
  });

  it("of an object the values that differ, a list being one; nothing when none does", () => {
    const { tuning } = defaults;
    expect(sends("tuning", tuning, { ...tuning, pan: 2 })).toEqual({ "tuning.pan": 2 });
    expect(sends("tuning", tuning, { ...tuning, window: [0, 0.5] })).toEqual({ "tuning.window": [0, 0.5] });
    expect(sends("tuning", tuning, { ...tuning, eyes: { ...tuning.eyes, R: { view: "bits" } } })).toEqual({ "tuning.eyes.R.view": "bits" });
    expect(sends("tuning", tuning, structuredClone(tuning))).toEqual({});
  });
});

describe("the writer", () => {
  function writer(oneInFlight?: boolean) {
    const sent: { set: Record<string, unknown>; answer(): Promise<void>; refuse(): Promise<void> }[] = [], answered = vi.fn();
    const w = stateWriter((set) => new Promise((resolve, reject) => {
      const then = (end: () => void) => async () => { end(); await new Promise((next) => setTimeout(next)); };
      sent.push({ set, answer: then(() => resolve({})), refuse: then(() => reject(new Error("no"))) });
    }), answered, oneInFlight);
    return { ...w, answered, sent, sets: () => sent.map(({ set }) => set) };
  }

  it("has one patch in flight; the edits made meanwhile merge by path and follow its answer", async () => {
    const w = writer(true);
    w.write({ verge: 1 });
    w.write({ verge: 2, "tuning.pan": 5 });
    w.write({ verge: 3 });
    expect(w.sets()).toEqual([{ verge: 1 }]);
    await w.sent[0]!.answer();
    expect(w.sets()).toEqual([{ verge: 1 }, { verge: 3, "tuning.pan": 5 }]);
  });

  it("or sends each edit at once", () => {
    const w = writer(false);
    w.write({ verge: 1 });
    w.write({ verge: 2 });
    expect(w.sets()).toEqual([{ verge: 1 }, { verge: 2 }]);
  });

  it.each([true, false])("shows the newest edit until its own answer (one in flight: %s)", async (oneInFlight) => {
    const w = writer(oneInFlight);
    w.write({ "tuning.pan": 1 });
    w.write({ "tuning.pan": 2 });
    await w.sent[0]!.answer();
    expect(w.shown("tuning", { pan: 1, depth: 4 })).toEqual({ pan: 2, depth: 4 });
    await w.sent[1]!.answer();
    expect(w.answered).toHaveBeenLastCalledWith(["tuning"]);
    expect(w.shown("tuning", { pan: 1.5, depth: 4 })).toEqual({ pan: 1.5, depth: 4 });
  });

  it("shows the session's value again after a refusal, and sends what waited", async () => {
    const w = writer(true);
    w.write({ zoom: "" });
    w.write({ verge: 1 });
    await w.sent[0]!.refuse();
    expect(w.shown("zoom", 9)).toBe(9);
    expect(w.sets()[1]).toEqual({ verge: 1 });
  });

  it("sends what waits when asked, and everything at once when the window goes", async () => {
    const w = writer(true);
    w.write({ verge: 1 });
    w.write({ verge: 2 });
    w.flush();
    expect(w.sets()).toEqual([{ verge: 1 }, { verge: 2 }]);
    w.write({ verge: 3 });
    expect(w.sent).toHaveLength(2);
    w.close();
    w.write({ verge: 4 });
    expect(w.sets().slice(2)).toEqual([{ verge: 3 }, { verge: 4 }]);
  });
});
