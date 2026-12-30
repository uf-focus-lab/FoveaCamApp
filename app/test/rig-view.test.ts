import { describe, expect, it } from "vitest";
import { leaderStart } from "@src/rig-view/leader";
import { rigModel } from "@src/rig-view/model";

describe("leaderStart", () => {
  const card = { x: 10, y: 10, width: 100, height: 40 };
  it("leaves a card at the point nearest to the part", () => {
    expect(leaderStart(card, { x: 200, y: 30 })).toEqual({ x: 110, y: 30 });
    expect(leaderStart(card, { x: 200, y: 200 })).toEqual({ x: 110, y: 50 });
  });
  it("draws none to a part under the card", () => expect(leaderStart(card, { x: 50, y: 20 })).toBeNull());
});

describe("rigModel", () => {
  const load = async () => "data:";
  it("is the file the build had", () => expect(rigModel({ "duo.glb": load })).toBe(load));
  it("is null in a build without it", () => expect(rigModel({})).toBeNull());
});
