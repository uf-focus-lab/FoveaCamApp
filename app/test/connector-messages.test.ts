import { describe, expect, it } from "vitest";
import { validateSchema } from "../lib/agent/schema";
import type { JsonSchema } from "../lib/agent/types";
import { parseConnectorMessage } from "../lib/connector/validation";

const parse = (message: unknown) => () => parseConnectorMessage(JSON.stringify(message));
const offering = (fields: object) => parse({ type: "commands", list: [{ name: "x", ...fields }] });
const nested = (depth: number): JsonSchema => depth ? { type: "array", items: nested(depth - 1) } : true;

describe("command schemas", () => {
  it.each<[string, unknown]>([
    ["anyOf that is not a list", { anyOf: {} }],
    ["empty anyOf", { anyOf: [] }],
    ["anyOf of something else", { anyOf: [5] }],
    ["enum that is not a list", { type: "string", enum: 5 }],
    ["enum without a type", { enum: ["a"] }],
    ["enum of objects", { type: "object", enum: [{}] }],
    ["const object", { const: {} }],
    ["unknown type", { type: "integer" }],
    ["type list", { type: ["string", "null"] }],
    ["no type", {}],
    ["not", { not: {} }],
    ["false", false],
    ["required that is not a list", { type: "object", required: 5 }],
    ["properties that are not an object", { type: "object", properties: [] }],
    ["unreadable property", { type: "object", properties: { a: { type: "integer" } } }],
    ["unreadable additionalProperties", { type: "object", additionalProperties: 5 }],
    ["array without items", { type: "array" }],
    ["unreadable items", { type: "array", items: { anyOf: 1 } }],
    ["prefixItems that are not a list", { type: "array", prefixItems: {} }],
    ["excessive nesting", nested(40)],
  ])("refuses %s in args and in result", (_name, schema) => {
    expect(offering({ args: schema })).toThrow(expect.objectContaining({ code: "bad_message", message: expect.stringMatching(/^x: args/) }));
    expect(offering({ result: schema })).toThrow(expect.objectContaining({ code: "bad_message", message: expect.stringMatching(/^x: result/) }));
  });

  it.each<[JsonSchema, unknown]>([
    [true, { any: "thing" }],
    [{ type: "null" }, null],
    [{ const: 3 }, 3],
    [{ type: "string", enum: ["a", "b"], description: "Which" }, "b"],
    [{ anyOf: [{ type: "null" }, { type: "number" }] }, 2],
    [{ type: "array", prefixItems: [{ type: "number" }, true], items: false }, [1, {}]],
    [{ type: "object", properties: { a: { type: "boolean" } }, required: ["a"], additionalProperties: { type: "string" } }, { a: true, b: "c" }],
    [nested(20), []],
  ])("accepts %j", (args, value) => {
    expect(offering({ args, result: args })()).toMatchObject({ list: [{ name: "x", args, unavailable: null }] });
    expect(validateSchema(args, value)).toBeNull();
  });
});

it("takes the messages of a call, and nothing by another name", () => {
  for (const type of ["ack", "done", "progress", "cancel"]) expect(parse({ type, id: 1 })()).toEqual({ type, id: 1 });
  expect(parse({ type: "result", id: 1 })).toThrow("Unknown message type result.");
  for (const field of ["ackMs", "doneMs"])
    expect(parse({ type: "invoke", id: 4, command: "a.b", [field]: "5" })).toThrow(expect.objectContaining({ id: 4, message: `${field} must be a number.` }));
});

describe("text lengths", () => {
  it.each<[string, object]>([
    ["kind", { type: "hello", name: "strip", kind: "k".repeat(65) }],
    ["description", { type: "commands", list: [{ name: "x", description: "d".repeat(1025) }] }],
    ["unavailable", { type: "commands", list: [{ name: "x", unavailable: "r".repeat(1025) }] }],
    ["command", { type: "invoke", id: 1, command: "c".repeat(130) }],
  ])("refuses a %s over its limit", (field, message) => {
    expect(parse(message)).toThrow(expect.objectContaining({ code: "bad_message", message: expect.stringContaining(field) }));
  });

  it("accepts the longest name a command can have", () => {
    const command = `${"p".repeat(64)}.${"c".repeat(64)}`;
    expect(parse({ type: "invoke", id: 1, command })()).toMatchObject({ command });
  });
});
