export const TELEMETRY_AUTH_PATH = "/telemetry/_auth/v1";
export const TELEMETRY_TRUSTED_MARKER = "trusted-lan";
export const TELEMETRY_RSA_PSS_SALT_LENGTH = 32;
export const TELEMETRY_SESSION_LIFETIME_MS = 5 * 60_000;

export interface TelemetryAuthInfo {
  version: 1;
  serverId: string;
  trustLan: boolean;
}

export interface TelemetryPairingResult {
  state: "pending" | "paired";
  clientId: string;
}

export interface TelemetryAuthChallenge {
  challengeId: string;
  serverId: string;
  purpose: "session";
  clientId: string;
  nonce: string;
  expiresAt: number;
}

export interface TelemetryClientSession {
  token: string;
  expiresAt: number;
}

/** UTF-8 bytes signed with RSA-PSS/SHA-256. Field order is part of protocol v1. */
export function telemetryChallengeBytes(challenge: TelemetryAuthChallenge) {
  const { serverId, purpose, clientId, challengeId, nonce, expiresAt } = challenge;
  return new TextEncoder().encode(JSON.stringify([
    "FoveaCam telemetry authentication v1", serverId, purpose, clientId, challengeId, nonce, expiresAt,
  ]));
}
