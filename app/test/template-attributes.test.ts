// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
//
// A component takes any attribute, so the type check passes a listener that lost its `@`.
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { parse } from "vue/compiler-sfc";

type Node = { type: number; name?: string; arg?: { content?: string }; value?: { content: string }; loc: { start: { line: number }; source: string }; props?: Node[]; children?: Node[] };
const ATTRIBUTE = 6;
const CALL = /^[\w$.]+\(.*\)$|=>/s, CSS = /^(?:rotate|scale|translate|matrix|url|var|calc|min|max|clamp|rgba?|hsla?|color-mix)\(/;

/** Attributes that read as a listener or a binding without its `@` or `:`. */
function mangled(source: string): string[] {
  const visit = (node: Node): string[] => [
    ...(node.props ?? []).filter((prop) => /^[A-Z][a-z]/.test((prop.type === ATTRIBUTE ? prop.name : prop.arg?.content) ?? "")
      || prop.type === ATTRIBUTE && CALL.test(prop.value?.content ?? "") && !CSS.test(prop.value!.content)),
  ].map((prop) => `${prop.loc.start.line}: ${prop.loc.source}`).concat((node.children ?? []).flatMap((child) => child.props || child.children ? visit(child) : []));
  const root = parse(source, { ignoreEmpty: false }).descriptor.template?.ast;
  return root ? visit(root as unknown as Node) : [];
}

it("finds a listener that lost its @", () => {
  const found = (attribute: string) => mangled(`<template><p><Tag ${attribute} /></p></template>`).length;
  expect(found(`Lfollow="session.call('follow')"`)).toBe(1);
  expect(found(`follow="session.call('follow')"`)).toBe(1);
  expect(found(`click="() => go()"`)).toBe(1);
  expect(found(`:Lfollow="go"`)).toBe(1);
  expect(found(`@follow="session.call('follow')" title="Follow (both)" transform="rotate(90)"`)).toBe(0);
});

it("every template binds what it means to bind", () => {
  const app = resolve(import.meta.dirname, "..");
  const files = ["src", "modules"].flatMap((dir) => (readdirSync(join(app, dir), { recursive: true }) as string[])
    .filter((name) => name.endsWith(".vue")).map((name) => join(dir, name)));
  expect(files.length).toBeGreaterThan(100);
  expect(files.flatMap((file) => mangled(readFileSync(join(app, file), "utf8")).map((line) => `${file}:${line}`))).toEqual([]);
});
