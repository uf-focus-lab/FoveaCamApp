// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import { describe, expect, it } from "vitest";
import { verdict } from "../src/components/dead-session";
import { bestHost } from "../src/connector/model";

/** An element whose nearest control or reading ancestor is `nearest`. */
function element(nearest: "control" | "reading" | null): Element {
  const found = nearest && { matches: () => nearest === "reading" };
  return { closest: () => found, ownerDocument: { body: null } } as unknown as Element;
}
const page = { contains: () => true } as unknown as Element, elsewhere = { contains: () => false } as unknown as Element;
const key = (name: string, ctrlKey = false) => ({ key: name, ctrlKey });

describe("a page whose session died", () => {
  it("stops a control and its default", () => {
    expect(verdict(element("control"), page)).toEqual({ stop: true, prevent: true });
    expect(verdict(element("control"), page, key(" "))).toEqual({ stop: true, prevent: true });
  });
  it("stops a pad or an image, whose default scrolls", () => {
    expect(verdict(element(null), page)).toEqual({ stop: true, prevent: false });
  });
  it("lets the drawer, a summary and the keys that only move about through", () => {
    expect(verdict(element("reading"), page).stop).toBe(false);
    expect(verdict(element(null), page, key("`", true)).stop).toBe(false);
    expect(verdict(element("control"), page, key("Tab")).stop).toBe(false);
  });
  it("leaves the title bar and the crash bar alone, but not a shortcut aimed at nothing", () => {
    expect(verdict(element("control"), elsewhere)).toEqual({ stop: false, prevent: false });
    expect(verdict(null, page, key("ArrowLeft"))).toEqual({ stop: true, prevent: false });
  });
});

it("a Connector address is one other devices can use, when there is one", () => {
  expect(bestHost(["127.0.0.1", "169.254.41.7", "192.168.1.20"])).toBe("192.168.1.20");
  expect(bestHost(["127.0.0.1", "169.254.41.7"])).toBe("169.254.41.7");
  expect(bestHost(["127.0.0.1"])).toBe("127.0.0.1");
});
