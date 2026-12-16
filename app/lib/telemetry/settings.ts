import { DEFAULT_TELEMETRY_CONFIG, type TelemetryServerConfig } from "./types";
import { telemetryRecord, validateTelemetryConfig } from "./validation";

export type TelemetrySettingsPatch = Partial<TelemetryServerConfig>;

export function telemetrySettingsPatch(base: TelemetryServerConfig, draft: TelemetryServerConfig): TelemetrySettingsPatch {
  const patch: TelemetrySettingsPatch = {};
  if (base.port !== draft.port) patch.port = draft.port;
  if (base.lan !== draft.lan) patch.lan = draft.lan;
  if (base.trustLan !== draft.trustLan) patch.trustLan = draft.trustLan;
  return patch;
}

/** Preserve explicit all-client protection when converting older settings. */
export function loadTelemetrySettings(input: unknown): TelemetryServerConfig {
  if (telemetryRecord(input) && !Object.hasOwn(input, "trustLan")) {
    const policy = input.authentication;
    if (policy !== undefined && policy !== "all" && policy !== "lan" && policy !== "off") {
      throw new TypeError("Invalid legacy telemetry authentication setting.");
    }
    input = { ...input, trustLan: policy === "all" ? false : DEFAULT_TELEMETRY_CONFIG.trustLan };
  }
  return validateTelemetryConfig(input);
}

/** The CLI can temporarily override the listener. Only fields edited in the window update saved preferences. */
export function planTelemetrySettings(saved: TelemetryServerConfig, effective: TelemetryServerConfig, input: unknown) {
  if (!telemetryRecord(input) || Object.keys(input).some(key => !["port", "lan", "trustLan"].includes(key))) {
    throw new TypeError("Invalid telemetry settings update.");
  }
  return {
    saved: validateTelemetryConfig({ ...saved, ...input }),
    effective: validateTelemetryConfig({ ...effective, ...input }),
  };
}
