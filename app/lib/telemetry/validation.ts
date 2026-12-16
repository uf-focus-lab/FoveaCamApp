import type { TelemetryFilter, TelemetryJson, TelemetryPublication, TelemetryQuery, TelemetryServerConfig } from "./types";

export class TelemetryError extends Error {
  constructor(readonly code: string, message: string, readonly status = 400) { super(message); }
}

export const MAX_TELEMETRY_BYTES = 512 * 1024;
export const MAX_TELEMETRY_RESULT_BYTES = 2 * 1024 * 1024;
export const MAX_TELEMETRY_PAGE = 256;

export function telemetryRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

export function validateTelemetryConfig(value: unknown): TelemetryServerConfig {
  if (!telemetryRecord(value) || typeof value.port !== "number" || !Number.isInteger(value.port)
    || value.port < 0 || value.port > 65535 || typeof value.lan !== "boolean"
    || typeof value.trustLan !== "boolean") {
    throw new TelemetryError("invalid_config", "Expected a port from 0 to 65535, a LAN setting, and a Trust LAN setting");
  }
  return { port: value.port, lan: value.lan, trustLan: value.trustLan };
}

export function validateTelemetryTopic(topic: unknown): string {
  if (typeof topic !== "string" || topic.length > 240
    || !topic.split("/").every(part => /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(part))) {
    throw new TelemetryError("invalid_topic", "Expected slash-separated topic segments of letters, digits, dashes, underscores or dots");
  }
  return topic;
}

/** Private app IPC can select the direct children of a topic namespace. */
export function telemetryTopicFamily(selector: string): string | undefined {
  return selector.endsWith("/*") ? validateTelemetryTopic(selector.slice(0, -2)) : undefined;
}

export function isTelemetryTopicChild(parent: string, topic: string): boolean {
  return topic.startsWith(parent + "/") && !topic.includes("/", parent.length + 1);
}

/** Copy and freeze JSON at the store boundary, including entry values supplied by app IPC. */
export function validateTelemetryPublication(value: unknown): TelemetryPublication {
  if (!telemetryRecord(value) || !Object.hasOwn(value, "payload")) {
    throw new TelemetryError("invalid_publication", "Expected an object with a payload");
  }
  if (value.metadata !== undefined && !telemetryRecord(value.metadata)) {
    throw new TelemetryError("invalid_metadata", "Expected metadata to be a JSON object");
  }
  const publishedAt = value.publishedAt;
  if (publishedAt !== undefined && (typeof publishedAt !== "number" || !Number.isSafeInteger(publishedAt))) {
    throw new TelemetryError("invalid_timestamp", "Expected publishedAt as an integer Unix time in milliseconds");
  }
  let remainingNodes = MAX_TELEMETRY_BYTES;
  const copy = (item: unknown, depth: number): TelemetryJson => {
    if (--remainingNodes < 0 || depth > 40) throw new TelemetryError("invalid_payload", "JSON is too complex");
    if (item === null || typeof item === "boolean" || typeof item === "string") return item;
    if (typeof item === "number" && Number.isFinite(item)) return item;
    if (Array.isArray(item)) {
      const array = Array.from(item, element => copy(element, depth + 1));
      Object.freeze(array);
      return array;
    }
    if (telemetryRecord(item)) {
      const record = Object.fromEntries(Object.entries(item).map(([key, element]) => [key, copy(element, depth + 1)]));
      return Object.freeze(record);
    }
    throw new TelemetryError("invalid_payload", "Expected a finite JSON value");
  };

  return {
    payload: copy(value.payload, 0),
    ...(value.metadata === undefined ? {} : { metadata: copy(value.metadata, 0) as Record<string, TelemetryJson> }),
    ...(publishedAt === undefined ? {} : { publishedAt }),
  };
}

function validateFilter(value: unknown): TelemetryFilter {
  if (!telemetryRecord(value) || !Array.isArray(value.path) || !value.path.length || value.path.length > 16
    || !value.path.every(part => (typeof part === "string" && part.length <= 256)
      || (typeof part === "number" && Number.isSafeInteger(part) && part >= 0))) {
    throw new TelemetryError("invalid_filter", "Expected a filter path with up to 16 own-property names or indices");
  }
  const path = value.path as (string | number)[];
  if (value.op === "exists") return { path, op: value.op };
  const { op, value: operand } = value;
  if (op !== "eq" && op !== "ne" && op !== "lt" && op !== "lte" && op !== "gt" && op !== "gte") {
    throw new TelemetryError("invalid_filter", "Unknown filter operator");
  }
  if (operand !== null && typeof operand !== "string" && typeof operand !== "boolean"
    && !(typeof operand === "number" && Number.isFinite(operand))) {
    throw new TelemetryError("invalid_filter", "Expected a scalar comparison value");
  }
  if (op !== "eq" && op !== "ne" && typeof operand !== "string" && typeof operand !== "number") {
    throw new TelemetryError("invalid_filter", "Ordering comparisons require a string or number");
  }
  return { path, op, value: operand };
}

export function validateTelemetryQuery(value: unknown): TelemetryQuery {
  if (!telemetryRecord(value)) throw new TelemetryError("invalid_query", "Expected a query object");
  const { order, limit, cursor, after, epoch, through, where } = value;
  if (order !== undefined && order !== "asc" && order !== "desc") {
    throw new TelemetryError("invalid_order", "Expected asc or desc order");
  }
  if (limit !== undefined && (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > MAX_TELEMETRY_PAGE)) {
    throw new TelemetryError("invalid_limit", "Expected a page limit from 1 to " + MAX_TELEMETRY_PAGE);
  }
  if ((cursor !== undefined && (typeof cursor !== "number" || !Number.isSafeInteger(cursor) || cursor < 1))
    || (after !== undefined && (typeof after !== "number" || !Number.isSafeInteger(after) || after < 0))
    || (through !== undefined && (typeof through !== "number" || !Number.isSafeInteger(through) || through < 0))) {
    throw new TelemetryError("invalid_cursor", "Expected a positive cursor and nonnegative after or through sequences");
  }
  if (epoch !== undefined && (typeof epoch !== "string" || epoch.length > 64)) {
    throw new TelemetryError("invalid_epoch", "Expected a telemetry epoch");
  }
  if (where !== undefined && (!Array.isArray(where) || where.length > 8)) {
    throw new TelemetryError("invalid_filter", "Expected up to 8 filter comparisons");
  }
  return { order, limit, cursor, after, epoch, through, where: where?.map(validateFilter) };
}

export function matchesTelemetryFilter(entry: unknown, filter: TelemetryFilter): boolean {
  let actual: unknown = entry;
  for (const part of filter.path) {
    if (!actual || typeof actual !== "object" || !Object.hasOwn(actual, part)) return false;
    actual = (actual as Record<string, unknown>)[part];
  }
  if (filter.op === "exists") return true;
  if (filter.op === "eq") return actual === filter.value;
  if (filter.op === "ne") return actual !== filter.value;
  let difference: number;
  if (typeof actual === "number" && typeof filter.value === "number") {
    difference = actual - filter.value;
  } else if (typeof actual === "string" && typeof filter.value === "string") {
    difference = actual < filter.value ? -1 : actual > filter.value ? 1 : 0;
  } else return false;
  switch (filter.op) {
    case "lt": return difference < 0;
    case "lte": return difference <= 0;
    case "gt": return difference > 0;
    case "gte": return difference >= 0;
  }
}
