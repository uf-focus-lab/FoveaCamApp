import { constants, createHash, createPublicKey, randomBytes, randomUUID, verify, type KeyObject } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  TELEMETRY_RSA_PSS_SALT_LENGTH, TELEMETRY_SESSION_LIFETIME_MS, telemetryChallengeBytes,
  type TelemetryAuthChallenge, type TelemetryClientSession, type TelemetryPairingResult,
} from "../lib/telemetry/pairing-protocol";
import type { TelemetryPairedClient, TelemetryPairingRequest, TelemetryPairingSnapshot } from "../lib/telemetry/types";
import { TelemetryError, telemetryRecord } from "../lib/telemetry/validation";

const PAIRING_LIFETIME = 5 * 60_000;
const CHALLENGE_LIFETIME = 60_000;
const MAX_PENDING = 32;
const MAX_CLIENTS = 128;
const MAX_CHALLENGES_PER_CLIENT = 8;
const MAX_SESSIONS_PER_CLIENT = 8;
const FINGERPRINT = /^[A-Za-z0-9_-]{43}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

interface PublicIdentity {
  publicKey: string;
  key: KeyObject;
  fingerprint: string;
}

interface Approved extends PublicIdentity { info: TelemetryPairedClient; }
interface Pending extends PublicIdentity { info: TelemetryPairingRequest; }
interface Session { clientId: string; expiresAt: number; }

function decodeBase64Url(value: unknown, maxLength: number): Buffer | null {
  if (typeof value !== "string" || value.length > maxLength || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const bytes = Buffer.from(value, "base64url");
  return bytes.toString("base64url") === value ? bytes : null;
}

function publicIdentity(publicKey: unknown): PublicIdentity {
  const der = decodeBase64Url(publicKey, 1000);
  if (der) try {
    const key = createPublicKey({ key: der, format: "der", type: "spki" });
    const details = key.asymmetricKeyDetails;
    const bits = details?.modulusLength ?? 0;
    if (key.asymmetricKeyType === "rsa" && bits >= 2048 && bits <= 4096 && details?.publicExponent === 65537n &&
      key.export({ format: "der", type: "spki" }).equals(der)) {
      return { publicKey: publicKey as string, key, fingerprint: createHash("sha256").update(der).digest("base64url") };
    }
  } catch { /* Use the same response for unsupported and malformed keys. */ }
  throw new TelemetryError("invalid_public_key", "Expected a 2048–4096-bit RSA public key in base64url SPKI format with exponent 65537");
}

function clientName(value: unknown): string {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name || name.length > 80 || /[\p{Cc}\p{Cf}]/u.test(name)) {
    throw new TelemetryError("invalid_client_name", "Expected a visible client name of 1–80 characters");
  }
  return name;
}

function unauthorized(message = "An active paired telemetry session is required"): never {
  throw new TelemetryError("unauthorized", message, 401);
}

/** Main-process key registry. Pending requests, challenges and sessions are launch-local. */
export class TelemetryPairing {
  readonly serverId: string;
  readonly storageError: string | null;
  private clients = new Map<string, Approved>();
  private readonly pending = new Map<string, Pending>();
  private readonly challenges = new Map<string, TelemetryAuthChallenge>();
  private readonly sessions = new Map<string, Session>();

  constructor(private readonly file?: string) {
    let serverId: string = randomUUID();
    let storageError: string | null = null;
    if (file) try {
      let json: string | undefined;
      try { json = readFileSync(file, "utf-8"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      if (json === undefined) this.persist(serverId, this.clients);
      else {
        const state: unknown = JSON.parse(json);
        if (!telemetryRecord(state) || state.version !== 1 || typeof state.serverId !== "string" || !UUID.test(state.serverId) ||
          !Array.isArray(state.clients) || state.clients.length > MAX_CLIENTS) throw new Error("Invalid pairing file");
        const clients = new Map<string, Approved>();
        for (const saved of state.clients) {
          if (!telemetryRecord(saved) || typeof saved.pairedAt !== "number" || !Number.isSafeInteger(saved.pairedAt) || saved.pairedAt < 0) {
            throw new Error("Invalid paired client");
          }
          const identity = publicIdentity(saved.publicKey);
          const id = identity.fingerprint;
          if (clients.has(id)) throw new Error("Duplicate paired client");
          const info = Object.freeze({ id, name: clientName(saved.name), fingerprint: id, pairedAt: saved.pairedAt });
          clients.set(id, { ...identity, info });
        }
        this.clients = clients;
        serverId = state.serverId;
      }
    } catch {
      storageError = "FoveaCam could not load saved telemetry pairing data.";
    }
    this.serverId = serverId;
    this.storageError = storageError;
  }

  private persist(serverId: string, clients: ReadonlyMap<string, Approved>): void {
    if (!this.file) return;
    const target = this.file;
    const temp = target + "." + randomUUID() + ".tmp";
    try {
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      const state = { version: 1, serverId, clients: [...clients.values()].map(({ publicKey, info }) => ({
        publicKey, name: info.name, pairedAt: info.pairedAt,
      })) };
      writeFileSync(temp, JSON.stringify(state), { mode: 0o600, flag: "wx", flush: true });
      renameSync(temp, target);
    } catch {
      try { rmSync(temp, { force: true }); } catch { /* Leave the prior registry intact. */ }
      throw new TelemetryError("pairing_storage_error", "FoveaCam could not save telemetry pairing data", 503);
    }
  }

  private ensureStorage(): void {
    if (this.storageError) throw new TelemetryError("pairing_storage_error", this.storageError, 503);
  }

  private prune(): void {
    const now = Date.now();
    for (const [id, request] of this.pending) if (request.info.expiresAt <= now) this.pending.delete(id);
    for (const [id, challenge] of this.challenges) if (challenge.expiresAt <= now) this.challenges.delete(id);
    for (const [token, session] of this.sessions) if (session.expiresAt <= now) this.sessions.delete(token);
  }

  snapshot(): TelemetryPairingSnapshot {
    this.prune();
    return {
      pending: [...this.pending.values()].map(({ info }) => info),
      clients: [...this.clients.values()].map(({ info }) => info),
      storageError: this.storageError,
    };
  }

  request(raw: unknown, address: string, origin: string | null): TelemetryPairingResult {
    this.ensureStorage();
    this.prune();
    if (!telemetryRecord(raw) || Object.keys(raw).some(field => field !== "name" && field !== "publicKey")) {
      throw new TelemetryError("invalid_pairing_request", "Send only the client name and RSA public key");
    }
    const name = clientName(raw.name);
    const identity = publicIdentity(raw.publicKey);
    const clientId = identity.fingerprint;
    if (this.clients.has(clientId)) return { state: "paired", clientId };
    if ([...this.pending.values()].some(({ info }) => info.clientId === clientId)) return { state: "pending", clientId };
    if (this.pending.size >= MAX_PENDING) throw new TelemetryError("pairing_limit", "Too many pending telemetry pairing requests", 429);
    const id = randomUUID(), requestedAt = Date.now();
    const info = Object.freeze({
      id, clientId, name, fingerprint: clientId, requestedAt, expiresAt: requestedAt + PAIRING_LIFETIME,
      address, origin: origin?.slice(0, 256) ?? null,
    });
    this.pending.set(id, { ...identity, info });
    return { state: "pending", clientId };
  }

  private pendingRequest(id: string): Pending {
    this.ensureStorage();
    this.prune();
    const pending = this.pending.get(id);
    if (!pending) throw new TelemetryError("pairing_request_missing", "This telemetry pairing request is no longer pending", 404);
    return pending;
  }

  approve(id: string): TelemetryPairedClient {
    const { info: pending, ...identity } = this.pendingRequest(id);
    if (this.clients.size >= MAX_CLIENTS) throw new TelemetryError("paired_client_limit", "Too many paired telemetry clients", 429);
    const info = Object.freeze({
      id: pending.clientId, name: pending.name, fingerprint: pending.fingerprint, pairedAt: Date.now(),
    });
    const clients = new Map(this.clients);
    clients.set(info.id, { ...identity, info });
    this.persist(this.serverId, clients);
    this.clients = clients;
    this.pending.delete(id);
    return info;
  }

  deny(id: string): TelemetryPairingRequest {
    const { info } = this.pendingRequest(id);
    this.pending.delete(id);
    return info;
  }

  revoke(id: string): TelemetryPairedClient {
    this.ensureStorage();
    const client = this.clients.get(id);
    if (!client) throw new TelemetryError("paired_client_missing", "This telemetry client is no longer paired", 404);
    const clients = new Map(this.clients);
    clients.delete(id);
    this.persist(this.serverId, clients);
    this.clients = clients;
    for (const [challengeId, challenge] of this.challenges) if (challenge.clientId === id) this.challenges.delete(challengeId);
    for (const [token, session] of this.sessions) if (session.clientId === id) this.sessions.delete(token);
    return client.info;
  }

  challenge(raw: unknown): TelemetryAuthChallenge {
    this.ensureStorage();
    this.prune();
    const clientId = telemetryRecord(raw) ? raw.clientId : undefined;
    if (typeof clientId !== "string" || !FINGERPRINT.test(clientId)) {
      throw new TelemetryError("invalid_client_id", "Expected the client's public key fingerprint");
    }
    if (!this.clients.has(clientId)) {
      if ([...this.pending.values()].some(({ info }) => info.clientId === clientId)) {
        throw new TelemetryError("pairing_pending", "Approve the telemetry pairing request in FoveaCam", 403);
      }
      throw new TelemetryError("client_unpaired", "This telemetry client has no approval in FoveaCam", 403);
    }
    if ([...this.challenges.values()].filter(challenge => challenge.clientId === clientId).length >= MAX_CHALLENGES_PER_CLIENT) {
      throw new TelemetryError("challenge_limit", "Too many outstanding challenges for this telemetry client", 429);
    }
    const challenge = Object.freeze({
      challengeId: randomUUID(), serverId: this.serverId, purpose: "session" as const, clientId,
      nonce: randomBytes(32).toString("base64url"), expiresAt: Date.now() + CHALLENGE_LIFETIME,
    });
    this.challenges.set(challenge.challengeId, challenge);
    return challenge;
  }

  session(raw: unknown): TelemetryClientSession {
    this.ensureStorage();
    this.prune();
    const challengeId = telemetryRecord(raw) ? raw.challengeId : undefined;
    const challenge = typeof challengeId === "string" ? this.challenges.get(challengeId) : undefined;
    if (!challenge) unauthorized("The telemetry authentication challenge is invalid or expired");
    this.challenges.delete(challenge.challengeId);
    const client = this.clients.get(challenge.clientId);
    if (!client) unauthorized();
    const signature = decodeBase64Url(telemetryRecord(raw) ? raw.signature : undefined, 685);
    const expectedBytes = Math.ceil(client.key.asymmetricKeyDetails!.modulusLength! / 8);
    if (!signature || signature.length !== expectedBytes || !verify("sha256", telemetryChallengeBytes(challenge), {
      key: client.key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: TELEMETRY_RSA_PSS_SALT_LENGTH,
    }, signature)) unauthorized("The telemetry authentication signature is invalid");

    const active = [...this.sessions].filter(([, session]) => session.clientId === challenge.clientId);
    if (active.length >= MAX_SESSIONS_PER_CLIENT) this.sessions.delete(active[0][0]);
    const token = randomBytes(32).toString("base64url"), expiresAt = Date.now() + TELEMETRY_SESSION_LIFETIME_MS;
    this.sessions.set(token, { clientId: challenge.clientId, expiresAt });
    return { token, expiresAt };
  }

  authenticate(token: unknown): TelemetryPairedClient {
    const session = typeof token === "string" && FINGERPRINT.test(token) ? this.sessions.get(token) : undefined;
    if (!session || session.expiresAt <= Date.now()) unauthorized();
    const client = this.clients.get(session.clientId);
    if (!client) unauthorized();
    return client.info;
  }

  isApproved(client: TelemetryPairedClient): boolean {
    return this.clients.get(client.id)?.info === client;
  }

  resetSessions(): void {
    this.challenges.clear();
    this.sessions.clear();
  }
}
