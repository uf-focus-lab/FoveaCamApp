import { expect, it, vi } from "vitest";
import { eyeRefusals, mirrorRefusal } from "@lib/mirror-refusal";

const range = Object.assign(new Error("x"), { code: "Range" });

it("names planner codes and keeps other errors as detail", () => {
  expect(mirrorRefusal(range)).toEqual({ fault: "Range", detail: null });
  expect(mirrorRefusal(new Error("The L mirror is held by multi-fovea")))
    .toEqual({ fault: "Refused", detail: "The L mirror is held by multi-fovea" });
});

it("publishes changes, reports only the first refusal, clears on accept", () => {
  const publish = vi.fn();
  const first = vi.fn();
  const r = eyeRefusals(publish, first);
  r.refuse("L", range);
  r.refuse("L", range);
  expect(first).toHaveBeenCalledOnce();
  expect(publish).toHaveBeenCalledOnce();
  expect(r.current).toEqual({ L: { fault: "Range", detail: null }, R: null });
  r.accept("R");
  expect(publish).toHaveBeenCalledOnce();
  r.accept("both");
  expect(r.current).toEqual({ L: null, R: null });
  r.refuse("both", range);
  expect(first).toHaveBeenCalledTimes(2);
});
