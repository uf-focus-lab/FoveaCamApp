// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Shape checks for what crosses the trust boundary: accessory messages and settings.
// spec: docs/spec/orchestration/connector.md#messages

import { PROVIDER_NAME } from "./dispatcher.js";
import { ConnectorError, type ConnectorCommand, type ConnectorConfig, type ConnectorMessage } from "./types.js";

type Fields = Record<string, unknown>;
const isObject = (value: unknown): value is Fields => !!value && typeof value === "object" && !Array.isArray(value);
const bad = (message: string) => new ConnectorError("bad_message", message);

function commandFrom(value: unknown): ConnectorCommand {
  if (!isObject(value) || typeof value.name !== "string" || !PROVIDER_NAME.test(value.name))
    throw new ConnectorError("bad_name", "A command name is 1-64 letters, digits, _ or -.");
  const { name, description, args, result, unavailable = null, moves } = value;
  if (unavailable !== null && typeof unavailable !== "string") throw bad(`${name}: unavailable must be null or a reason.`);
  if (description !== undefined && typeof description !== "string") throw bad(`${name}: description must be a string.`);
  if (moves !== undefined && typeof moves !== "boolean") throw bad(`${name}: moves must be true or false.`);
  for (const schema of [args, result])
    if (schema !== undefined && typeof schema !== "boolean" && !isObject(schema)) throw bad(`${name}: a schema must be an object.`);
  return { name, description, args, result, unavailable, moves } as ConnectorCommand;
}

export function parseConnectorMessage(text: string): ConnectorMessage {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw bad("Expected one JSON object per message."); }
  if (!isObject(value)) throw bad("Expected one JSON object per message.");
  switch (value.type) {
    case "hello":
      if (typeof value.name !== "string" || !PROVIDER_NAME.test(value.name))
        throw new ConnectorError("bad_name", "A name is 1-64 letters, digits, _ or -.");
      return { type: "hello", name: value.name, kind: typeof value.kind === "string" ? value.kind : "" };
    case "commands": {
      if (!Array.isArray(value.list)) throw bad("commands needs a list.");
      const list = value.list.map(commandFrom);
      if (new Set(list.map(c => c.name)).size !== list.length) throw new ConnectorError("bad_name", "Two commands share a name.");
      return { type: "commands", peer: String(value.peer ?? ""), list };
    }
    case "invoke": case "cancel": case "progress": case "result": case "error": {
      if (value.type === "error" && value.id === null) return value as unknown as ConnectorMessage;
      if (!Number.isSafeInteger(value.id)) throw bad(`${value.type} needs an integer id.`);
      if (value.type === "invoke") {
        if (typeof value.command !== "string") throw bad("invoke needs a command.");
        if (value.timeoutMs !== undefined && typeof value.timeoutMs !== "number") throw bad("timeoutMs must be a number.");
      }
      return value as unknown as ConnectorMessage;
    }
    default: throw bad(`Unknown message type ${String(value.type)}.`);
  }
}

export function validateConnectorConfig(value: unknown): ConnectorConfig {
  if (!isObject(value)) throw new TypeError("Expected connector settings.");
  const { enabled, scope, port } = value;
  if (typeof enabled !== "boolean") throw new TypeError("enabled must be on or off.");
  if (scope !== "local" && scope !== "lan") throw new TypeError("scope must be local or lan.");
  if (!Number.isInteger(port) || (port as number) < 0 || (port as number) > 65535) throw new TypeError("port must be 0-65535.");
  return { enabled, scope, port: port as number };
}
