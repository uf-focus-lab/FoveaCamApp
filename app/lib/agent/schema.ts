import type { JsonSchema } from "./types";
/** Strict JSON validation: unsupported compiler types are rejected, never guessed. */
export function validateSchema(schema: JsonSchema, value: unknown, path = "$", depth = 0): string | null {
  if (depth > 32) return `${path}: excessive nesting`;
  if (schema === true) return null;
  if (schema === false || "not" in schema) return `${path}: unsupported type`;
  if (schema.anyOf) return schema.anyOf.some(s => validateSchema(s, value, path, depth + 1) === null) ? null : `${path}: does not match any allowed type`;
  if ("const" in schema) return Object.is(schema.const, value) ? null : `${path}: expected ${JSON.stringify(schema.const)}`;
  if (schema.enum && !schema.enum.includes(value)) return `${path}: invalid choice`;
  if (schema.type === "null") return value == null ? null : `${path}: expected null`;
  if (schema.type === "number") return typeof value === "number" && Number.isFinite(value) ? null : `${path}: expected finite number`;
  if (schema.type === "string" || schema.type === "boolean") return typeof value === schema.type ? null : `${path}: expected ${schema.type}`;
  if (schema.type === "array") {
    if (!Array.isArray(value)) return `${path}: expected array`;
    if (typeof schema.minItems === "number" && value.length < schema.minItems || typeof schema.maxItems === "number" && value.length > schema.maxItems) return `${path}: wrong array length`;
    for (let i = 0; i < value.length; i++) {
      const item = (schema.prefixItems as JsonSchema[] | undefined)?.[i] ?? schema.items ?? false;
      const error = validateSchema(item, value[i], `${path}[${i}]`, depth + 1); if (error) return error;
    }
    return null;
  }
  if (schema.type === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value)) return `${path}: expected object`;
    for (const key of schema.required ?? []) if (!Object.hasOwn(value, key)) return `${path}.${key}: required`;
    for (const [key, v] of Object.entries(value)) {
      if (["__proto__", "constructor", "prototype"].includes(key)) return `${path}.${key}: prohibited key`;
      const child = schema.properties?.[key] ?? schema.additionalProperties ?? false;
      if (child === false && !Object.hasOwn(schema.properties ?? {}, key)) return `${path}.${key}: unknown property`;
      const error = validateSchema(child, v, `${path}.${key}`, depth + 1); if (error) return error;
    }
    return null;
  }
  return `${path}: unsupported schema`;
}
