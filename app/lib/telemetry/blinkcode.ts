import type { TypedTelemetryTopic } from "./instance.js";
import type { TelemetryJson } from "./types.js";

const BLINKCODE_STRIP_NAMESPACE = "blinkcode/strip";
export const BLINKCODE_STRIP_TOPICS = `${BLINKCODE_STRIP_NAMESPACE}/*`;

export type BlinkCodeStripPattern = {
  kind: "packed";
  leds: number;
  segments: number;
  periodUs: number;
  rowMaskBase64: string;
} | {
  kind: "checker";
  leds: number;
  activeLeds: number;
  rows: number;
  dutyBp: number;
  periodUs: number;
  invert: boolean;
};

export type BlinkCodeStripReport = {
  version: 1;
  jobId: string;
  boardId: string;
  generation?: number;
} & (
  | { state: "active"; confirmation: "chain" | "master-only"; pattern: BlinkCodeStripPattern }
  | { state: "stopped"; confirmation: "chain" | "master-only" }
  | { state: "uncertain"; confirmation: "unknown"; attemptedPattern?: BlinkCodeStripPattern }
);

function object(v: TelemetryJson): v is { [key: string]: TelemetryJson } {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}
function int(n: TelemetryJson, min: number, max: number): n is number {
  return typeof n === "number" && Number.isInteger(n) && n >= min && n <= max;
}

function acceptsPattern(v: TelemetryJson): v is BlinkCodeStripPattern {
  if (!object(v) || !int(v.leds, 1, 256) || !int(v.periodUs, 1, 0xffffffff)) return false;
  switch (v.kind) {
    case "packed": {
      if (!int(v.segments, 1, 512) || v.periodUs < v.segments || typeof v.rowMaskBase64 !== "string")
        return false;
      const bytes = v.segments * Math.ceil(v.leds / 8);
      const padding = (3 - bytes % 3) % 3;
      return v.rowMaskBase64.length === Math.ceil(bytes / 3) * 4
        && /^[A-Za-z0-9+/]+={0,2}$/.test(v.rowMaskBase64)
        && v.rowMaskBase64.length - v.rowMaskBase64.replace(/=+$/, "").length === padding;
    }
    case "checker":
      return int(v.activeLeds, 1, v.leds) && int(v.rows, 1, 512)
        && int(v.dutyBp, 0, 10000) && typeof v.invert === "boolean";
    default: return false;
  }
}

/** The report describes a publisher observation at a point in time. */
export function blinkCodeStripPattern(serial: string): TypedTelemetryTopic<BlinkCodeStripReport> {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(serial)) throw new Error("Expected a BlinkCode strip serial");
  return {
    topic: `${BLINKCODE_STRIP_NAMESPACE}/${serial}`,
    accepts(v): v is BlinkCodeStripReport {
      if (!object(v) || v.version !== 1 || typeof v.jobId !== "string" || !v.jobId
          || v.boardId !== serial
          || (v.generation !== undefined && !int(v.generation, 0, 0xffffffff))) return false;
      if (v.state === "uncertain")
        return v.confirmation === "unknown" &&
          (v.attemptedPattern === undefined || acceptsPattern(v.attemptedPattern));
      if (v.confirmation !== "chain" && v.confirmation !== "master-only") return false;
      return v.state === "stopped" || (v.state === "active" && acceptsPattern(v.pattern));
    },
  };
}
