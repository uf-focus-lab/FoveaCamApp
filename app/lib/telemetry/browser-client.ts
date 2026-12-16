import {
  TELEMETRY_AUTH_PATH, TELEMETRY_RSA_PSS_SALT_LENGTH, TELEMETRY_SESSION_LIFETIME_MS, telemetryChallengeBytes,
  type TelemetryAuthChallenge, type TelemetryAuthInfo, type TelemetryClientSession, type TelemetryPairingResult,
} from "./pairing-protocol";
import type { TelemetryConnection } from "./types";
import { TelemetryError, validateTelemetryTopic } from "./validation";

interface BrowserIdentity {
  fingerprint: string;
  publicKey: string;
  privateKey: CryptoKey;
}

interface BrowserTelemetryOptions {
  name: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  onPairingPending?: (fingerprint: string) => void;
}

export interface BrowserTelemetryClient {
  serverId: string;
  trustLan: boolean;
  fingerprint: string | null;
  expiresAt: number | null;
  fetchTopic(topic: string, init?: RequestInit, query?: URLSearchParams): Promise<Response>;
  openTopic(topic: string, signal?: AbortSignal): Promise<WebSocket>;
}

const NETWORK_OPTIONS = {
  cache: "no-store", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
} as const;
const KEY_STORE = "identities";
const BASE64URL_32 = /^[A-Za-z0-9_-]{43}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

function base64url(bytes: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function openIdentityStore(signal: AbortSignal): Promise<IDBDatabase> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("fovea-telemetry-client", 1);
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    request.onupgradeneeded = () => { request.result.createObjectStore(KEY_STORE); };
    request.onsuccess = () => {
      signal.removeEventListener("abort", abort);
      if (signal.aborted) request.result.close();
      else resolve(request.result);
    };
    request.onerror = () => {
      signal.removeEventListener("abort", abort);
      reject(request.error);
    };
  });
}

function storedIdentity(db: IDBDatabase, serverId: string, signal: AbortSignal, candidate?: BrowserIdentity): Promise<BrowserIdentity | undefined> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(KEY_STORE, candidate ? "readwrite" : "readonly");
    const store = transaction.objectStore(KEY_STORE);
    const request = store.get(serverId);
    let identity: BrowserIdentity | undefined;
    request.onsuccess = () => {
      identity = request.result as BrowserIdentity | undefined;
      if (!identity && candidate) {
        store.add(candidate, serverId);
        identity = candidate;
      }
    };
    const abort = () => {
      try { transaction.abort(); } catch { /* It has already finished. */ }
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
    transaction.oncomplete = () => {
      signal.removeEventListener("abort", abort);
      resolve(identity);
    };
    transaction.onabort = () => {
      signal.removeEventListener("abort", abort);
      reject(transaction.error ?? new Error("Could not store the browser telemetry identity."));
    };
  });
}

async function browserIdentity(serverId: string, signal: AbortSignal): Promise<BrowserIdentity> {
  if (!globalThis.isSecureContext || !globalThis.crypto?.subtle || !globalThis.indexedDB) {
    throw new Error("Telemetry pairing requires a secure browser context and IndexedDB. Use an HTTPS or localhost page.");
  }
  const db = await openIdentityStore(signal);
  try {
    const saved = await storedIdentity(db, serverId, signal);
    if (saved) return saved;
    const pair = await crypto.subtle.generateKey({
      name: "RSA-PSS", modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256",
    }, false, ["sign", "verify"]);
    const publicKey = await crypto.subtle.exportKey("spki", pair.publicKey);
    const fingerprint = await crypto.subtle.digest("SHA-256", publicKey);
    // The readwrite transaction chooses one key if two tabs generate a key together.
    return (await storedIdentity(db, serverId, signal, {
      fingerprint: base64url(fingerprint), publicKey: base64url(publicKey), privateKey: pair.privateKey,
    }))!;
  } finally {
    db.close();
  }
}

function pause(signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, 1000);
    function abort() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener("abort", abort, { once: true });
  });
}

async function openSocket(url: URL, token?: string, signal?: AbortSignal): Promise<WebSocket> {
  const timeout = AbortSignal.timeout(10_000);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  deadline.throwIfAborted();
  const socket = new WebSocket(url);
  return new Promise((resolve, reject) => {
    const listeners = new AbortController();
    const options = { signal: listeners.signal };
    const ready = () => {
      listeners.abort();
      resolve(socket);
    };
    const fail = (error: unknown) => {
      listeners.abort();
      socket.close();
      reject(error);
    };
    socket.addEventListener("open", () => {
      if (token) socket.send(JSON.stringify({ op: "auth", token }) + "\n");
      else ready();
    }, options);
    socket.addEventListener("message", ({ data }) => {
      try {
        for (const line of String(data).trim().split("\n")) {
          const response = JSON.parse(line);
          if (response.op === "authenticated") return ready();
          if (response.op === "error") throw new Error(response.error?.message ?? "Telemetry authentication failed.");
        }
      } catch (error) {
        fail(error);
      }
    }, options);
    socket.addEventListener("error", () => fail(new Error("The telemetry WebSocket could not connect.")), options);
    socket.addEventListener("close", () => fail(new Error("The telemetry WebSocket closed during connection.")), options);
    deadline.addEventListener("abort", () => fail(deadline.reason), { once: true, ...options });
  });
}

/**
 * Connect with a copied descriptor to pin the FoveaCam installation.
 * Pass a URL string to discover the server ID on first contact.
 */
export async function connectTelemetryBrowser(
  endpoint: string | Pick<TelemetryConnection, "httpUrl" | "serverId">,
  options: BrowserTelemetryOptions,
): Promise<BrowserTelemetryClient> {
  const serverId = typeof endpoint === "string" ? undefined : endpoint.serverId;
  if (typeof endpoint !== "string" && (typeof serverId !== "string" || !UUID.test(serverId))) {
    throw new Error("The connection descriptor must contain a valid server ID.");
  }
  const base = new URL(typeof endpoint === "string" ? endpoint : endpoint.httpUrl);
  if (!["http:", "https:"].includes(base.protocol) || base.username || base.password || base.search || base.hash ||
      !["/", "/telemetry", "/telemetry/"].includes(base.pathname)) {
    throw new Error("Enter the HTTP telemetry base URL.");
  }
  base.pathname = "/telemetry/";
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 120_000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;

  async function authJson<T>(operation: string, signal: AbortSignal, body?: object): Promise<T> {
    const response = await fetch(new URL(TELEMETRY_AUTH_PATH + "/" + operation, base), {
      ...NETWORK_OPTIONS, signal,
      ...(body === undefined ? {} : {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      }),
    });
    const data = await response.json().catch(() => null);
    signal.throwIfAborted();
    if (!response.ok) {
      throw new TelemetryError(data?.error?.code ?? "auth_failed", data?.error?.message ?? "Telemetry authentication failed.", response.status);
    }
    return data as T;
  }

  const info = await authJson<TelemetryAuthInfo>("info", signal);
  if (info?.version !== 1 || typeof info.trustLan !== "boolean" || typeof info.serverId !== "string" || !UUID.test(info.serverId)) {
    throw new Error("The endpoint returned an invalid telemetry connection.");
  }
  if (serverId !== undefined && info.serverId !== serverId) throw new Error("The endpoint belongs to a different FoveaCam installation.");
  let fingerprint: string | null = null;
  let session: TelemetryClientSession | undefined;
  let sessionToken: (() => Promise<string>) | undefined;
  if (!info.trustLan) {
    const { fingerprint: clientId, publicKey, privateKey } = await browserIdentity(info.serverId, signal);
    const pairing = await authJson<TelemetryPairingResult>("pair", signal, { publicKey, name: options.name });
    if (pairing?.clientId !== clientId || (pairing.state !== "pending" && pairing.state !== "paired")) {
      throw new Error("The pairing response did not match this browser's fingerprint.");
    }
    if (pairing.state === "pending") options.onPairingPending?.(clientId);

    let renewAt = 0;
    async function proveIdentity(signal: AbortSignal, waitForApproval: boolean): Promise<string> {
      let challenge: TelemetryAuthChallenge;
      for (;;) {
        try {
          challenge = await authJson<TelemetryAuthChallenge>("challenge", signal, { clientId });
          break;
        } catch (error) {
          if (!waitForApproval || !(error instanceof TelemetryError) || error.code !== "pairing_pending") throw error;
          await pause(signal);
        }
      }
      if (challenge?.serverId !== info.serverId || challenge.clientId !== clientId || challenge.purpose !== "session" ||
          typeof challenge.challengeId !== "string" || !UUID.test(challenge.challengeId) ||
          typeof challenge.nonce !== "string" || !BASE64URL_32.test(challenge.nonce) ||
          !Number.isSafeInteger(challenge.expiresAt) || challenge.expiresAt < 0) {
        throw new Error("The challenge did not match this telemetry connection.");
      }
      const signed = await crypto.subtle.sign({ name: "RSA-PSS", saltLength: TELEMETRY_RSA_PSS_SALT_LENGTH }, privateKey, telemetryChallengeBytes(challenge));
      const startedAt = performance.now();
      const next = await authJson<TelemetryClientSession>("session", signal, {
        challengeId: challenge.challengeId, signature: base64url(signed),
      });
      if (typeof next?.token !== "string" || !BASE64URL_32.test(next.token) ||
          !Number.isSafeInteger(next.expiresAt) || next.expiresAt <= challenge.expiresAt) {
        throw new Error("The endpoint returned an invalid telemetry session.");
      }
      session = next;
      // Measure the lease locally so a different server wall clock cannot delay renewal.
      renewAt = startedAt + TELEMETRY_SESSION_LIFETIME_MS - 30_000;
      return next.token;
    }

    await proveIdentity(signal, pairing.state === "pending");
    let renewal: Promise<string> | undefined;
    sessionToken = async () => {
      if (session && performance.now() < renewAt) return session.token;
      renewal ??= proveIdentity(AbortSignal.timeout(10_000), false).finally(() => { renewal = undefined; });
      return renewal;
    };
    fingerprint = clientId;
  }

  return {
    serverId: info.serverId,
    trustLan: info.trustLan,
    fingerprint,
    get expiresAt() { return session?.expiresAt ?? null; },
    async fetchTopic(topic, init = {}, query) {
      const url = new URL(validateTelemetryTopic(topic), base);
      if (query) url.search = query.toString();
      const headers = new Headers(init.headers);
      init.signal?.throwIfAborted();
      const token = await sessionToken?.();
      if (token) headers.set("Authorization", "Bearer " + token);
      else headers.delete("Authorization");
      return fetch(url, { ...init, ...NETWORK_OPTIONS, headers });
    },
    async openTopic(topic, signal) {
      const url = new URL(validateTelemetryTopic(topic), base);
      url.protocol = base.protocol === "https:" ? "wss:" : "ws:";
      signal?.throwIfAborted();
      return openSocket(url, await sessionToken?.(), signal);
    },
  };
}
