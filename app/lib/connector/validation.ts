// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Shape checks for what crosses the trust boundary: accessory messages and settings.
// spec: docs/spec/orchestration/connector.md#messages

import { dialUrl } from "./dial-url.js";
import { PROVIDER_NAME } from "./dispatcher.js";
import { ConnectorError, type ConnectorCommand, type ConnectorConfig, type ConnectorMessage } from "./types.js";

const MAX_KIND_CHARS = 64;
const MAX_TEXT_CHARS = 1024;
/** `<provider>.<command>`, each at most 64. */
const MAX_COMMAND_CHARS = 129;
const MAX_SCHEMA_DEPTH = 32;
const MAX_DIALS = 16;

type Fields = Record<string, unknown>;
const isObject = (value: unknown): value is Fields => !!value && typeof value === "object" && !Array.isArray(value);

/** `id` is the refused `invoke`'s own, so its caller gets the answer. */
export class RefusedMessage extends ConnectorError {
  constructor(message: string, readonly id: number | null = null) { super("bad_message", message); }
}
const bad = (message: string) => new RefusedMessage(message);

const isScalar = (value: unknown) => value === null || ["string", "number", "boolean"].includes(typeof value);

/** Why `validateSchema` could not check a value against this schema; null when it can. */
function schemaFault(schema: unknown, path: string, depth = 0): string | null {
  if (depth > MAX_SCHEMA_DEPTH) return `${path}: more than ${MAX_SCHEMA_DEPTH} levels`;
  if (typeof schema === "boolean") return null;
  if (!isObject(schema)) return `${path}: a schema must be an object, true or false`;
  const every = (value: unknown, at: string): string | null => {
    if (!Array.isArray(value)) return `${at} must be a list`;
    return firstFault(value.map((child, i) => [child, `${at}[${i}]`]));
  };
  const firstFault = (children: [unknown, string][]): string | null => {
    for (const [child, at] of children) {
      const fault = schemaFault(child, at, depth + 1);
      if (fault) return fault;
    }
    return null;
  };
  const { anyOf, type, properties, required, additionalProperties, items, prefixItems } = schema;
  if ("not" in schema) return `${path}: not is not supported`;
  if ("anyOf" in schema) return Array.isArray(anyOf) && !anyOf.length ? `${path}.anyOf is empty` : every(anyOf, `${path}.anyOf`);
  if ("const" in schema) return isScalar(schema.const) ? null : `${path}.const must be a string, number, boolean or null`;
  if ("enum" in schema && !(Array.isArray(schema.enum) && schema.enum.length && schema.enum.every(isScalar)))
    return `${path}.enum must list strings, numbers, booleans or null`;
  switch (type) {
    case "null": case "number": case "string": case "boolean": return null;
    case "array":
      if (items === undefined && prefixItems === undefined) return `${path}: an array needs items or prefixItems`;
      return (prefixItems === undefined ? null : every(prefixItems, `${path}.prefixItems`))
        ?? (items === undefined ? null : schemaFault(items, `${path}.items`, depth + 1));
    case "object":
      if (required !== undefined && !(Array.isArray(required) && required.every(key => typeof key === "string")))
        return `${path}.required must list property names`;
      if (properties !== undefined && !isObject(properties)) return `${path}.properties must be an object`;
      return firstFault(Object.entries(properties ?? {}).map(([key, child]) => [child, `${path}.${key}`]))
        ?? (additionalProperties === undefined ? null : schemaFault(additionalProperties, `${path}.additionalProperties`, depth + 1));
    default:
      return `${path}: type must be object, array, string, number, boolean or null; use true to accept anything`;
  }
}

function commandFrom(value: unknown): ConnectorCommand {
  if (!isObject(value) || typeof value.name !== "string" || !PROVIDER_NAME.test(value.name))
    throw new ConnectorError("bad_name", "A command name is 1-64 letters, digits, _ or -.");
  const { name, description, args, result, unavailable = null, moves, open } = value;
  if (unavailable !== null && typeof unavailable !== "string") throw bad(`${name}: unavailable must be null or a reason.`);
  if (description !== undefined && typeof description !== "string") throw bad(`${name}: description must be a string.`);
  if ((unavailable?.length ?? 0) > MAX_TEXT_CHARS || (description?.length ?? 0) > MAX_TEXT_CHARS)
    throw bad(`${name}: description and unavailable are at most ${MAX_TEXT_CHARS} characters.`);
  if (moves !== undefined && typeof moves !== "boolean") throw bad(`${name}: moves must be true or false.`);
  if (open !== undefined && typeof open !== "boolean") throw bad(`${name}: open must be true or false.`);
  for (const [field, schema] of Object.entries({ args, result })) {
    const fault = schema === undefined ? null : schema === false ? `${field}: false accepts nothing` : schemaFault(schema, field);
    if (fault) throw bad(`${name}: ${fault}.`);
  }
  return { name, description, args, result, unavailable, moves, open } as ConnectorCommand;
}

export function parseConnectorMessage(text: string): ConnectorMessage {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw bad("Expected one JSON object per message."); }
  if (!isObject(value)) throw bad("Expected one JSON object per message.");
  switch (value.type) {
    case "hello": {
      if (typeof value.name !== "string" || !PROVIDER_NAME.test(value.name))
        throw new ConnectorError("bad_name", "A name is 1-64 letters, digits, _ or -.");
      const kind = typeof value.kind === "string" ? value.kind : "";
      if (kind.length > MAX_KIND_CHARS) throw bad(`kind is at most ${MAX_KIND_CHARS} characters.`);
      return { type: "hello", name: value.name, kind };
    }
    case "commands": {
      if (!Array.isArray(value.list)) throw bad("commands needs a list.");
      const list = value.list.map(commandFrom);
      if (new Set(list.map(c => c.name)).size !== list.length) throw new ConnectorError("bad_name", "Two commands share a name.");
      return { type: "commands", peer: String(value.peer ?? ""), list };
    }
    case "invoke": case "cancel": case "ack": case "progress": case "done": case "error": {
      if (value.type === "error" && value.id === null) return value as unknown as ConnectorMessage;
      if (!Number.isSafeInteger(value.id)) throw bad(`${value.type} needs an integer id.`);
      if (value.type === "invoke") {
        const id = value.id as number;
        if (typeof value.command !== "string" || value.command.length > MAX_COMMAND_CHARS)
          throw new RefusedMessage(`invoke needs a command of at most ${MAX_COMMAND_CHARS} characters.`, id);
        for (const field of ["ackMs", "doneMs"])
          if (value[field] !== undefined && typeof value[field] !== "number") throw new RefusedMessage(`${field} must be a number.`, id);
      }
      return value as unknown as ConnectorMessage;
    }
    default: throw bad(`Unknown message type ${String(value.type)}.`);
  }
}

export function validateConnectorConfig(value: unknown): ConnectorConfig {
  if (!isObject(value)) throw new TypeError("Expected connector settings.");
  const { enabled, scope, port, dial = [] } = value;
  if (typeof enabled !== "boolean") throw new TypeError("enabled must be on or off.");
  if (scope !== "local" && scope !== "lan") throw new TypeError("scope must be local or lan.");
  if (!Number.isInteger(port) || (port as number) < 0 || (port as number) > 65535) throw new TypeError("port must be 0-65535.");
  if (!Array.isArray(dial) || !dial.every(url => typeof url === "string")) throw new TypeError("dial must be a list of addresses.");
  const peers = [...new Set(dial.map(dialUrl))];
  if (peers.length > MAX_DIALS) throw new TypeError(`At most ${MAX_DIALS} peers can be dialled.`);
  return { enabled, scope, port: port as number, dial: peers };
}
