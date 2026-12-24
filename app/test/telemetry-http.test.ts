import http from "node:http";
import { constants, createHash, generateKeyPairSync, sign } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UtilityHttpServer } from "../electron/utility-http";
import { utilityAddresses, utilityPeerIsLoopback } from "../electron/utility-http-access";
import { TelemetryStore, TELEMETRY_RETENTION } from "../electron/telemetry-store";
import { DEFAULT_TELEMETRY_CONFIG, type TelemetryConnection } from "../lib/telemetry/types";
import { TELEMETRY_AUTH_PATH, TELEMETRY_TRUSTED_MARKER, telemetryChallengeBytes, type TelemetryAuthChallenge } from "../lib/telemetry/pairing-protocol";

const origin = "https://browser.example:8443";
const topic = "blinkcode/strip/strip-master-1";
const lanAddress = utilityAddresses(true).find(address => !address.startsWith("127."));
const servers: UtilityHttpServer[] = [];
const directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map(server => server.stop()));
  for (const directory of directories.splice(0)) rmSync(directory, { force: true, recursive: true });
});

async function launch(config = DEFAULT_TELEMETRY_CONFIG, execute?: (code: string) => Promise<unknown>, registry?: string) {
  const server = new UtilityHttpServer({ apps: () => [], instances: () => [], request: async () => null, execute }, registry);
  servers.push(server);
  await server.start(config);
  return server;
}

async function rest(connection: TelemetryConnection, path: string, options: {
  method?: string; headers?: Record<string, string>; body?: unknown; host?: string;
} = {}) {
  const url = new URL(connection.httpUrl);
  const data = options.body === undefined ? undefined : JSON.stringify(options.body);
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: any }>((resolve, reject) => {
    const req = http.request({
      host: options.host ?? url.hostname,
      port: Number(url.port),
      path,
      method: options.method ?? "GET",
      headers: {
        ...(data === undefined ? {} : { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(data)) }),
        ...options.headers,
      },
    }, res => {
      let text = "";
      res.setEncoding("utf8").on("data", chunk => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: text ? JSON.parse(text) : null }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(data);
  });
}

interface TestSocket extends NodeJS.EventEmitter {
  send(value: string): void;
  close(): void;
}
const WsClient = createRequire(import.meta.url)("ws") as new (
  url: string, options?: { origin?: string; headers?: Record<string, string> },
) => TestSocket;

async function websocket(connection: TelemetryConnection, from?: string, host?: string, headers?: Record<string, string>) {
  const url = new URL(topic, connection.wsUrl);
  if (host) url.hostname = host;
  const ws = new WsClient(url.href, { origin: from, headers });
  const frames: any[] = [];
  const ended = once(ws, "close");
  ws.on("message", (buffer: Buffer) => {
    for (const line of buffer.toString().trim().split("\n")) frames.push(JSON.parse(line));
  });
  await once(ws, "open");
  const send = (...rows: object[]) => ws.send(rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  const next = async (op: string) => {
    while (!frames.some(row => row.op === op)) {
      await Promise.race([once(ws, "message"), ended.then(() => { throw new Error("Socket closed while waiting for " + op); })]);
    }
    return frames.splice(frames.findIndex(row => row.op === op), 1)[0];
  };
  return { ws, frames, send, next, ended };
}

function write(connection: TelemetryConnection, payload: unknown) {
  return rest(connection, "/telemetry/" + topic, { method: "POST", body: { payload } });
}

const protectedConfig = { ...DEFAULT_TELEMETRY_CONFIG, trustLan: false };
const bearer = (token: string) => ({ Authorization: "Bearer " + token });

function clientKey() {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const der = publicKey.export({ type: "spki", format: "der" });
  return { privateKey, publicKey: der.toString("base64url"), clientId: createHash("sha256").update(der).digest("base64url") };
}

function auth(connection: TelemetryConnection, op: string, body: unknown, from = origin) {
  return rest(connection, TELEMETRY_AUTH_PATH + "/" + op, { method: "POST", headers: { Origin: from }, body });
}

function proof(challenge: TelemetryAuthChallenge, key: ReturnType<typeof clientKey>) {
  const signature = sign("sha256", telemetryChallengeBytes(challenge), {
    key: key.privateKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32,
  }).toString("base64url");
  return { challengeId: challenge.challengeId, signature };
}

async function session(connection: TelemetryConnection, key: ReturnType<typeof clientKey>) {
  const challenge = await auth(connection, "challenge", { clientId: key.clientId });
  expect(challenge.status).toBe(200);
  const granted = await auth(connection, "session", proof(challenge.body, key), "null");
  expect(granted.status).toBe(200);
  return granted.body as { token: string; expiresAt: number };
}

async function pair(server: UtilityHttpServer, key = clientKey(), name = "Browser publisher") {
  const queued = await auth(server.connection()!, "pair", { publicKey: key.publicKey, name });
  expect(queued.body).toEqual({ state: "pending", clientId: key.clientId });
  server.approvePairing(server.snapshot().pairing.pending.find(pending => pending.clientId === key.clientId)!.id);
  return key;
}

function registryPath() {
  directories.push(mkdtempSync(join(tmpdir(), "fovea-telemetry-test-")));
  return join(directories.at(-1)!, "telemetry-pairings.registry");
}

describe("telemetry topic store", () => {
  it("preserves immutable provenance, filters own properties, and pins descending pages", () => {
    const store = new TelemetryStore();
    const publication = { payload: { type: "checker", leds: [0, 1] }, publishedAt: 70 };
    const entry = store.publish(topic, publication, { transport: "app", instanceId: "live-one" });
    publication.payload.leds[1] = 0;
    expect(entry.payload).toEqual({ type: "checker", leds: [0, 1] });
    expect(entry.source).toEqual({ transport: "app", instanceId: "live-one" });
    expect(entry.publishedAt).toBe(70);
    expect(Object.isFrozen(entry.payload)).toBe(true);
    const latest = store.publish(topic, { payload: { type: "other" } }, { transport: "http" });
    const first = store.query(topic, { limit: 1 });
    expect(first.entries).toEqual([latest]);
    expect(first.nextCursor).toBe(latest.seq);
    store.publish(topic, { payload: "later" }, { transport: "ws" });
    expect(store.query(topic, { cursor: first.nextCursor!, epoch: first.epoch, through: first.through }).entries).toEqual([entry]);
    expect(store.latest(topic, { where: [{ path: ["payload", "leds", 1], op: "eq", value: 1 }] })).toEqual(entry);
    expect(store.latest(topic, { where: [{ path: ["payload", "constructor"], op: "exists" }] })).toBeNull();
    expect(() => store.query(topic, { epoch: "old" })).toThrow(/different app launch/);
  });

  it("bounds retention and page bytes, exposes gaps, and invalidates history on clear", () => {
    const store = new TelemetryStore();
    const publish = (payload: unknown) => store.publish(topic, { payload }, { transport: "app" });
    for (let i = 0; i <= TELEMETRY_RETENTION.entriesPerTopic; i++) publish(i);
    expect(store.query(topic, { after: 0, limit: 1 }).gap).toBe(true);
    expect(store.summary(topic)).toMatchObject({ entries: TELEMETRY_RETENTION.entriesPerTopic, oldestSeq: 2, droppedThrough: 1 });

    const removed = store.clear(topic);
    expect(store.exists(topic)).toBe(false);
    expect(store.query(topic, { after: removed.seq - 1 }).gap).toBe(true);
    for (let i = 0; i < 5; i++) publish("x".repeat(500 * 1024));
    const first = store.query(topic);
    expect(first.entries).toHaveLength(4);
    expect(first.nextCursor).toBe(first.entries.at(-1)!.seq);
    expect(store.query(topic, { through: first.through, epoch: first.epoch, cursor: first.nextCursor! }).entries).toHaveLength(1);
  });

  it("keeps a conservative gap after a cleared topic's slot is reused", () => {
    const store = new TelemetryStore();
    const publish = (name: string) => store.publish(name, { payload: name }, { transport: "app" });
    const oldest = publish(topic);
    publish(topic);
    for (let i = 0; i < TELEMETRY_RETENTION.topics - 1; i++) publish("fixture/" + i);
    const first = store.query(topic, { order: "asc", limit: 1 });
    expect(first.gap).toBe(false);
    expect(first.nextCursor).toBe(oldest.seq);

    const clear = store.clear(topic);
    publish("fixture/replacement");
    expect(store.query(topic, { after: oldest.seq })).toMatchObject({
      entries: [], gap: true, topic: { droppedThrough: clear.seq },
    });
    expect(store.query("fixture/0").gap).toBe(false);

    const otherClear = store.clear("fixture/0");
    const restored = publish(topic);
    expect(store.query(topic, { after: oldest.seq })).toMatchObject({
      entries: [restored], gap: true, topic: { droppedThrough: otherClear.seq },
    });
    expect(store.query(topic, { after: otherClear.seq }).gap).toBe(false);
    expect(store.query(topic, { order: "asc", cursor: first.nextCursor!, through: first.through, epoch: first.epoch }))
      .toMatchObject({ entries: [], gap: true });
  });
});

describe("shared utility HTTP", () => {
  it("serves local REST without a token and grants preflight from any browser origin", async () => {
    const server = await launch();
    const connection = server.connection()!;
    expect(connection.trustLan).toBe(true);
    expect(connection.token).toBe(TELEMETRY_TRUSTED_MARKER);
    expect(server.status()).toMatchObject({ host: "127.0.0.1", config: { lan: false } });
    const telemetry = "/telemetry/" + topic;
    expect((await rest(connection, "/telemetry/", { headers: { Host: "unexpected.test" } })).status).toBe(403);
    expect((await rest(connection, telemetry, { method: "HEAD" })).status).toBe(404);
    expect((await rest(connection, telemetry + "?token=forbidden")).status).toBe(400);
    const preflight = await rest(connection, telemetry, {
      method: "OPTIONS", headers: {
        Origin: origin, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "authorization, content-type",
        "Access-Control-Request-Private-Network": "true",
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers).toMatchObject({
      "access-control-allow-origin": "*", "access-control-allow-headers": "Authorization, Content-Type",
      "access-control-allow-private-network": "true",
    });
    expect(preflight.headers["access-control-allow-methods"]).toContain("POST");

    const published = await rest(connection, telemetry, {
      method: "POST", headers: { Origin: origin },
      body: { payload: { mode: "checker", valid: true }, metadata: { owner: "BlinkCode" }, publishedAt: 200, seq: -9, source: { transport: "app" } },
    });
    expect(published.status).toBe(201);
    expect(published.headers["access-control-allow-origin"]).toBe("*");
    expect(published.body).toMatchObject({
      seq: 1, topic, receivedAt: expect.any(Number), publishedAt: 200, source: { transport: "http", origin, peer: "127.0.0.1" },
    });
    expect((await rest(connection, telemetry, { method: "HEAD" })).status).toBe(200);
    expect((await rest(connection, telemetry + "?view=latest", { headers: { Origin: "null" } })).body).toEqual(published.body);
    const where = encodeURIComponent(JSON.stringify([{ path: ["payload", "valid"], op: "eq", value: true }]));
    const queried = await rest(connection, telemetry + "?where=" + where);
    expect(queried.body.entries).toEqual([published.body]);
    const log = server.snapshot().events.find(row => row.op === "GET" && row.direction === "tx")!;
    expect(server.eventDetail(log.seq)).toEqual(queried.body);

    expect((await rest(connection, telemetry, { method: "DELETE" })).body).toMatchObject({ kind: "clear", seq: 2, topic });
    expect((await rest(connection, telemetry, { method: "HEAD" })).status).toBe(404);
  });

  it("keeps Agent opt-in, credentials, origin checks, and execution isolated from Trust LAN", async () => {
    const execute = vi.fn(async () => "executed");
    const server = await launch(DEFAULT_TELEMETRY_CONFIG, execute);
    const connection = server.connection()!;
    const sendCode = (headers: Record<string, string> = {}, path = "/agent/v1/execute/main") =>
      rest(connection, path, { method: "POST", headers, body: { code: "1 + 1" } });
    expect((await sendCode()).status).toBe(503);
    const trusted = "https://agent.example";
    await server.agent.enable({ allowedOrigins: [trusted] });
    const agent = server.agent.connection()!;
    expect((await rest(connection, "/v1")).status).toBe(404);
    expect((await sendCode()).status).toBe(401);
    expect((await sendCode({ Authorization: "Bearer " + connection.token })).status).toBe(401);
    const agentAuth = { Authorization: "Bearer " + agent.token };
    const denied = await sendCode({ ...agentAuth, Origin: origin });
    expect(denied.status).toBe(403);
    expect(denied.headers["access-control-allow-origin"]).toBeUndefined();
    const preflight = await rest(connection, "/agent/v1/execute/main", { method: "OPTIONS", headers: { Origin: origin } });
    expect(preflight.status).toBe(403);
    expect(preflight.headers["access-control-allow-origin"]).toBeUndefined();
    expect((await sendCode(agentAuth, "/telemetry/../agent/v1/execute/main")).status).toBe(400);
    expect(execute).not.toHaveBeenCalled();
    const allowed = await sendCode({ ...agentAuth, Origin: trusted });
    expect(allowed.status).toBe(200);
    expect(allowed.headers["access-control-allow-origin"]).toBe(trusted);
    expect(execute).toHaveBeenCalledExactlyOnceWith("1 + 1");
  });

  it("validates bounded JSON and rejects malformed topic paths", async () => {
    const server = await launch();
    const connection = server.connection()!;
    expect((await write(connection, "x".repeat(512 * 1024))).status).toBe(413);
    expect((await rest(connection, "/telemetry/a%2Fb")).status).toBe(400);
    expect((await rest(connection, "/telemetry/a/../" + topic)).status).toBe(400);
    expect((await rest(connection, "/telemetry/" + topic + "?limit=0")).status).toBe(400);
    expect(server.store.exists(topic)).toBe(false);
  });

  it("includes CORS on telemetry errors and bounds all header pairs before routing", async () => {
    const server = await launch();
    const connection = server.connection()!;
    const path = "/telemetry/" + topic;
    expect((await rest(connection, path, { headers: { Origin: "" } })).status).toBe(200);
    const malformed = await rest(connection, "/telemetry/a%2Fb", { headers: { Origin: "null" } });
    expect(malformed.status).toBe(400);
    expect(malformed.headers["access-control-allow-origin"]).toBe("*");

    const padding = Object.fromEntries(Array.from({ length: 32 }, (_, index) => ["X-Header-" + index, "test"]));
    const headers = { Host: new URL(connection.httpUrl).host, ...padding, Origin: "https://unapproved.test" };
    const overflow = await rest(connection, path, { method: "POST", headers, body: { payload: "ignored" } });
    expect(overflow.status).toBe(431);
    expect(overflow.headers["access-control-allow-origin"]).toBe("*");
    expect(server.store.exists(topic)).toBe(false);

    const ws = new WsClient(connection.wsUrl + topic, { headers: padding, origin });
    const [error] = await once(ws, "error");
    expect(error).toHaveProperty("message", "Unexpected server response: 431");
    expect(server.snapshot().peers).toEqual([]);
  });

  it("retains the old listener on bind failure and history on a successful rebind", async () => {
    const server = await launch();
    const first = server.connection()!;
    const original = await write(first, "first");
    const blocker = http.createServer();
    blocker.listen(0, "127.0.0.1");
    await once(blocker, "listening");
    const port = (blocker.address() as { port: number }).port;
    try {
      await expect(server.configure({ ...DEFAULT_TELEMETRY_CONFIG, port })).rejects.toThrow(/EADDRINUSE/);
      expect(server.connection()).toEqual(first);
      expect((await rest(first, "/telemetry/" + topic + "?view=latest")).body).toEqual(original.body);
    } finally { await new Promise<void>(resolve => blocker.close(() => resolve())); }

    await server.agent.enable();
    await server.configure({ ...DEFAULT_TELEMETRY_CONFIG, port });
    expect(server.agent.status().enabled).toBe(false);
    const next = server.connection()!;
    expect(next.serverId).toBe(first.serverId);
    expect(next.httpUrl).not.toBe(first.httpUrl);
    expect((await rest(next, "/telemetry/" + topic + "?view=latest")).body).toEqual(original.body);
  });

  it.skipIf(!lanAddress)("applies Trust LAN to LAN peers while leaving trusted execution loopback-only", async () => {
    const server = await launch({ ...protectedConfig, lan: true });
    await server.agent.enable();
    const connection = server.connection()!;
    const agentToken = server.agent.connection()!.token;
    const headers = {
      Host: "127.0.0.1:" + server.status().port, Origin: "http://localhost",
      "X-Forwarded-For": "127.0.0.1", Forwarded: "for=127.0.0.1",
    };
    const get = (authorization?: string) => rest(connection, "/telemetry/", {
      host: lanAddress, headers: { ...headers, ...(authorization ? { Authorization: "Bearer " + authorization } : {}) },
    });
    expect((await rest(connection, "/agent/v1/execute/main", { host: lanAddress, headers: { ...headers, Authorization: "Bearer " + agentToken } })).status).toBe(403);
    const denied = await get();
    expect(denied.status).toBe(401);
    expect(denied.headers["access-control-allow-origin"]).toBe("*");
    expect((await get(agentToken)).status).toBe(401);
    expect((await get(TELEMETRY_TRUSTED_MARKER)).status).toBe(401);
    const { token } = await session(connection, await pair(server));
    expect((await get(token)).status).toBe(200);

    const rejected = await websocket(connection, origin, lanAddress, headers);
    rejected.send({ op: "publish", payload: "ignored" });
    expect((await rejected.ended)[0]).toBe(1008);
    const allowed = await websocket(connection, origin, lanAddress, headers);
    allowed.send({ op: "auth", token }, { op: "publish", payload: "LAN" });
    expect(await allowed.next("authenticated")).toMatchObject({ topic });
    expect(await allowed.next("published")).toMatchObject({ entry: { payload: "LAN", source: { peer: lanAddress } } });

    await server.configure({ ...DEFAULT_TELEMETRY_CONFIG, lan: true });
    expect(server.agent.status().enabled).toBe(true);
    expect((await get()).status).toBe(200);
    const anonymous = await websocket(connection, "null", lanAddress, headers);
    anonymous.send({ op: "subscribe" });
    expect(await anonymous.next("subscribed")).toMatchObject({ epoch: server.store.epoch });
  });

  it("recognizes native and mapped loopback addresses from the socket only", () => {
    const isLoopback = (remoteAddress?: string) => utilityPeerIsLoopback({ socket: { remoteAddress } } as http.IncomingMessage);
    for (const address of ["127.0.0.1", "127.23.1.2", "::1", "0:0:0:0:0:0:0:1", "::ffff:127.0.0.1", "::ffff:7f00:1"]) {
      expect(isLoopback(address), address).toBe(true);
    }
    for (const address of ["192.168.1.2", "::ffff:192.168.1.2", "2001:db8::1", "::127.0.0.1", "127.invalid", undefined]) {
      expect(isLoopback(address), address).toBe(false);
    }
  });
});

describe("telemetry client pairing and sessions", () => {
  it("keeps discovery and preflight public and rejects legacy or Agent credentials on protected topics", async () => {
    const server = await launch(protectedConfig);
    const connection = server.connection()!;
    expect(connection).not.toHaveProperty("token");
    const discovery = await rest(connection, TELEMETRY_AUTH_PATH + "/info", { headers: { Origin: origin } });
    expect(discovery).toMatchObject({ status: 200, body: { version: 1, serverId: connection.serverId, trustLan: false } });
    expect(discovery.headers["access-control-allow-origin"]).toBe("*");
    const preflight = await rest(connection, TELEMETRY_AUTH_PATH + "/pair", { method: "OPTIONS", headers: { Origin: "null" } });
    expect(preflight).toMatchObject({ status: 204, headers: { "access-control-allow-origin": "*", "access-control-allow-methods": "POST, OPTIONS" } });
    await server.agent.enable();
    const agentToken = server.agent.connection()!.token;
    for (const method of ["GET", "HEAD", "POST", "DELETE"]) {
      const denied = await rest(connection, "/telemetry/" + topic, { method, headers: bearer(agentToken) });
      expect(denied.status).toBe(401);
      expect(denied.headers["access-control-allow-origin"]).toBe("*");
    }
    expect((await rest(connection, "/telemetry/", { headers: bearer(TELEMETRY_TRUSTED_MARKER) })).status).toBe(401);
    expect((await auth(connection, "pair", { publicKey: "not-der", name: "Browser" })).body.error.code).toBe("invalid_public_key");
    const ecDer = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey.export({ type: "spki", format: "der" });
    expect((await auth(connection, "pair", { publicKey: ecDer.toString("base64url"), name: "Elliptic curve" })).status).toBe(400);
    const key = clientKey();
    const privateDer = key.privateKey.export({ type: "pkcs8", format: "der" }).toString("base64url");
    const privateJwk = key.privateKey.export({ format: "jwk" });
    for (const publicKey of [privateDer, privateJwk]) {
      expect((await auth(connection, "pair", { publicKey, name: "Browser" })).body.error.code).toBe("invalid_public_key");
    }
    expect((await auth(connection, "pair", { publicKey: key.publicKey, privateKey: privateDer, name: "Browser" })).body.error.code)
      .toBe("invalid_pairing_request");
    expect((await auth(connection, "pair", { publicKey: "A".repeat(4096), name: "Large request" })).status).toBe(413);
    expect(server.snapshot().pairing.pending).toEqual([]);
    await server.configure(DEFAULT_TELEMETRY_CONFIG);
    expect((await auth(connection, "pair", { publicKey: "unused", name: "Browser" })).body.error.code).toBe("pairing_disabled");
    expect((await rest(connection, "/telemetry/", { headers: { Origin: "null" } })).status).toBe(200);
  });

  it("requires local approval, preserves the displayed request, and rejects wrong, replayed, and expired proofs", async () => {
    const server = await launch(protectedConfig);
    const connection = server.connection()!;
    const key = clientKey(), stranger = clientKey();
    const { publicKey, clientId } = key;
    expect((await auth(connection, "challenge", { clientId })).body.error.code).toBe("client_unpaired");
    const enqueue = (name: string) => auth(connection, "pair", { publicKey, name });
    expect((await enqueue("First browser")).body).toEqual({ state: "pending", clientId });
    expect((await enqueue("Alternate name")).body).toEqual({ state: "pending", clientId });
    expect((await auth(connection, "challenge", { clientId })).body.error.code).toBe("pairing_pending");
    const [request] = server.snapshot().pairing.pending;
    expect(request).toMatchObject({ origin, address: "127.0.0.1", name: "First browser", fingerprint: clientId });
    server.denyPairing(request.id);
    expect(() => server.approvePairing(request.id)).toThrow(/no longer pending/);
    expect((await auth(connection, "challenge", { clientId })).body.error.code).toBe("client_unpaired");

    await pair(server, key, "Approved browser");
    expect((await enqueue("Another name")).body).toEqual({ state: "paired", clientId });
    expect(server.snapshot().pairing.clients).toEqual([{ id: clientId, name: "Approved browser", fingerprint: clientId, pairedAt: expect.any(Number) }]);
    const nextChallenge = async (): Promise<TelemetryAuthChallenge> => (await auth(connection, "challenge", { clientId })).body;
    const wrong = await nextChallenge();
    expect((await auth(connection, "session", proof(wrong, stranger))).status).toBe(401);
    expect((await auth(connection, "session", proof(wrong, key))).status).toBe(401);
    const original = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(original);
    const expiring = await nextChallenge();
    clock.mockReturnValue(expiring.expiresAt);
    expect((await auth(connection, "session", proof(expiring, key))).status).toBe(401);

    const challenge = await nextChallenge();
    expect(challenge).toMatchObject({ serverId: connection.serverId, clientId, purpose: "session" });
    expect(JSON.parse(Buffer.from(telemetryChallengeBytes(challenge)).toString("utf8"))).toEqual([
      "FoveaCam telemetry authentication v1", connection.serverId, "session", clientId,
      challenge.challengeId, challenge.nonce, challenge.expiresAt,
    ]);
    const signed = proof(challenge, key);
    const grant = await auth(connection, "session", signed, "null");
    expect(grant.status).toBe(200);
    expect((await auth(connection, "session", signed)).status).toBe(401);
    const path = "/telemetry/" + topic;
    const result = await rest(connection, path, {
      method: "POST", headers: { ...bearer(grant.body.token), Origin: "https://different.example" },
      body: { payload: "paired", source: { clientId: stranger.clientId, clientName: "Forged identity" } },
    });
    expect(result.body.source).toMatchObject({ clientId, clientName: "Approved browser", origin: "https://different.example" });
    const logs = server.snapshot().events.map(row => server.eventDetail(row.seq));
    expect(JSON.stringify(logs)).not.toContain(signed.signature);
    expect(JSON.stringify(logs)).not.toContain(grant.body.token);
    expect(JSON.stringify(logs)).not.toContain(challenge.nonce);

    const established = await websocket(connection, "https://different.example");
    established.send({ op: "auth", token: grant.body.token });
    await established.next("authenticated");
    clock.mockReturnValue(grant.body.expiresAt);
    expect((await rest(connection, path, { headers: bearer(grant.body.token) })).status).toBe(401);
    established.send({ op: "query" });
    expect(await established.next("query")).toMatchObject({ page: { entries: [result.body] } });
    const expired = await websocket(connection, origin);
    expired.send({ op: "auth", token: grant.body.token });
    expect((await expired.ended)[0]).toBe(1008);
  });

  it("persists public keys and isolates revocation across clients, active sockets, and uploads", async () => {
    const registry = registryPath();
    const first = await launch(protectedConfig, undefined, registry);
    const firstConnection = first.connection()!;
    const left = await pair(first, clientKey(), "Left client");
    const right = await pair(first, clientKey(), "Right client");
    const stale = await session(firstConnection, left);
    expect(JSON.parse(readFileSync(registry, "utf8"))).toEqual({ version: 1, serverId: firstConnection.serverId, clients: [
      { name: "Left client", pairedAt: expect.any(Number), publicKey: left.publicKey },
      { name: "Right client", pairedAt: expect.any(Number), publicKey: right.publicKey },
    ] });
    await first.stop();

    const second = await launch(protectedConfig, undefined, registry);
    const connection = second.connection()!;
    expect(connection.serverId).toBe(firstConnection.serverId);
    expect((await rest(connection, "/telemetry/", { headers: bearer(stale.token) })).status).toBe(401);
    const leftSession = await session(connection, left), rightSession = await session(connection, right);
    const leftSocket = await websocket(connection, origin), rightSocket = await websocket(connection, "null");
    leftSocket.send({ op: "auth", token: leftSession.token }, { op: "subscribe" });
    rightSocket.send({ op: "auth", token: rightSession.token }, { op: "subscribe" });
    await leftSocket.next("subscribed");
    await rightSocket.next("subscribed");
    expect(second.snapshot().peers.map(peer => peer.clientId)).toEqual([left.clientId, right.clientId]);

    const data = JSON.stringify({ payload: "revoked mid-upload" });
    const upload = http.request(new URL(topic, connection.httpUrl), { method: "POST", headers: {
      ...bearer(leftSession.token), "Content-Type": "application/json", "Content-Length": data.length, Expect: "100-continue",
    } });
    const response = once(upload, "response"), continued = once(upload, "continue");
    upload.flushHeaders();
    await continued;
    const inFlight = await auth(connection, "challenge", { clientId: left.clientId });
    second.revokeClient(left.clientId);
    upload.end(data);
    const [reply] = await response as [http.IncomingMessage];
    reply.resume();
    expect(reply.statusCode).toBe(401);
    expect(second.store.exists(topic)).toBe(false);
    expect((await leftSocket.ended)[0]).toBe(1008);
    expect((await auth(connection, "session", proof(inFlight.body, left))).status).toBe(401);
    expect((await rest(connection, "/telemetry/", { headers: bearer(leftSession.token) })).status).toBe(401);
    expect((await rest(connection, "/telemetry/", { headers: bearer(rightSession.token) })).status).toBe(200);
    rightSocket.send({ op: "publish", payload: "still paired" });
    expect(await rightSocket.next("published")).toMatchObject({ entry: { payload: "still paired", source: {
      clientId: right.clientId, clientName: "Right client", origin: "null",
    } } });
    await second.stop();

    const third = await launch(protectedConfig, undefined, registry);
    expect(third.snapshot().pairing.clients.map(client => client.id)).toEqual([right.clientId]);
    expect((await auth(third.connection()!, "challenge", { clientId: left.clientId })).body.error.code).toBe("client_unpaired");
    expect((await session(third.connection()!, right)).token).not.toBe(rightSession.token);
  });

  it("fails closed on unreadable pairing storage and commits approval and revocation only after saving", async () => {
    const registry = registryPath();
    const server = await launch(protectedConfig, undefined, registry);
    const connection = server.connection()!;
    const key = clientKey();
    await auth(connection, "pair", { publicKey: key.publicKey, name: "Browser" });
    const [pending] = server.snapshot().pairing.pending;
    const previous = registry + ".backup";
    renameSync(registry, previous);
    mkdirSync(registry);
    expect(() => server.approvePairing(pending.id)).toThrow(/could not save/);
    expect(server.snapshot().pairing).toMatchObject({ clients: [], pending: [pending] });
    rmSync(registry, { recursive: true });
    renameSync(previous, registry);
    server.approvePairing(pending.id);
    const grant = await session(connection, key);
    renameSync(registry, previous);
    mkdirSync(registry);
    expect(() => server.revokeClient(key.clientId)).toThrow(/could not save/);
    expect((await rest(connection, "/telemetry/", { headers: bearer(grant.token) })).status).toBe(200);
    await server.stop();

    rmSync(registry, { recursive: true });
    writeFileSync(registry, "{broken");
    const corrupt = await launch(protectedConfig, undefined, registry);
    expect(corrupt.snapshot().pairing).toMatchObject({ clients: [], storageError: expect.any(String) });
    expect((await rest(corrupt.connection()!, TELEMETRY_AUTH_PATH + "/info")).body.error.code).toBe("pairing_storage_error");
    expect((await auth(corrupt.connection()!, "pair", { publicKey: key.publicKey, name: "Browser" })).status).toBe(503);
    expect(readFileSync(registry, "utf8")).toBe("{broken");
  });
});

describe("telemetry WebSocket JSONL", () => {
  it("handles bidirectional publish and subscriptions without a local token and accepts optional auth", async () => {
    const server = await launch();
    const connection = server.connection()!;
    const first = await write(connection, { kind: "old" });
    const client = await websocket(connection, origin);
    expect(server.snapshot().peers).toMatchObject([{ origin, authenticated: false, authenticationRequired: false }]);
    client.send({ op: "subscribe", id: "sub", after: 0 });
    expect(await client.next("subscribed")).toMatchObject({ id: "sub", page: { entries: [first.body], nextCursor: null } });
    await server.agent.enable();
    await server.agent.disable();

    client.send({ op: "publish", payload: { kind: "checker" }, id: 2 });
    const output = await client.next("published");
    expect(output).toMatchObject({ id: 2, entry: { topic, source: { origin, transport: "ws", connectionId: expect.any(String) } } });
    expect((await client.next("entry")).entry).toEqual(output.entry);
    client.send({ op: "query", id: 3, query: { where: [{ path: ["payload", "kind"], op: "eq", value: "checker" }] } });
    expect(await client.next("query")).toMatchObject({ id: 3, page: { entries: [output.entry] } });
    client.send({ op: "auth", token: connection.token, id: "auth" });
    expect(await client.next("authenticated")).toMatchObject({ id: "auth", topic });
    expect(server.snapshot().peers).toMatchObject([{ origin, authenticated: false, authenticationRequired: false }]);
    const authLog = server.snapshot().events.find(row => row.op === "auth")!;
    expect(server.eventDetail(authLog.seq)).toEqual({ op: "auth" });
    expect(server.snapshot().events.filter(row => row.entrySeq === output.entry.seq).map(row => row.direction)).toEqual(["tx", "tx", "rx"]);

    await rest(connection, "/telemetry/" + topic, { method: "DELETE" });
    expect(await client.next("clear")).toMatchObject({ topic, seq: 3 });
    client.ws.close();
    await client.ended;
    await expect.poll(() => server.snapshot().peers).toEqual([]);
    expect(server.snapshot().events.find(row => row.op === "disconnect")).toMatchObject({ origin, topic });
  });

  it("requires separate WebSocket authentication and rejects overlong line lists atomically", async () => {
    const server = await launch(protectedConfig);
    const connection = server.connection()!;
    await server.agent.enable();
    const rejected = await websocket(connection, origin);
    rejected.send({ op: "auth", token: server.agent.connection()!.token }, { op: "publish", payload: "ignored" });
    expect((await rejected.ended)[0]).toBe(1008);
    expect(server.store.exists(topic)).toBe(false);

    const client = await websocket(connection);
    client.send({ op: "auth", token: (await session(connection, await pair(server))).token });
    await client.next("authenticated");
    client.ws.send(JSON.stringify({ op: "publish", payload: "ignored-prefix" }) + "\n".repeat(70)
      + JSON.stringify({ op: "publish", payload: "ignored-suffix" }));
    expect((await client.ended)[0]).toBe(1008);
    expect(server.store.exists(topic)).toBe(false);
  });

  it("applies policy changes to existing peers and revalidates an in-flight REST publication", async () => {
    const server = await launch();
    const connection = server.connection()!;
    const path = "/telemetry/" + topic;
    const anonymous = await websocket(connection, "null");
    anonymous.send({ op: "subscribe" });
    await anonymous.next("subscribed");
    const data = JSON.stringify({ payload: "in flight" });
    const url = new URL(path, connection.httpUrl);
    const upload = http.request(url, {
      method: "POST", headers: { "Content-Type": "application/json", "Content-Length": data.length, Expect: "100-continue" },
    });
    const response = once(upload, "response");
    const continued = once(upload, "continue");
    upload.flushHeaders();
    await continued;
    await server.configure(protectedConfig);
    upload.end(data);
    const [res] = await response as [http.IncomingMessage];
    res.resume();
    expect(res.statusCode).toBe(401);
    expect(server.store.exists(topic)).toBe(false);
    expect((await anonymous.ended)[0]).toBe(1008);
    expect(server.connection()).toMatchObject({ trustLan: false, serverId: connection.serverId });
    expect(server.connection()).not.toHaveProperty("token");
    expect((await rest(connection, path, { headers: { Origin: origin } })).status).toBe(401);
    expect((await rest(connection, path, { headers: bearer(TELEMETRY_TRUSTED_MARKER) })).status).toBe(401);

    const pending = await websocket(connection, origin);
    expect(server.snapshot().peers.at(-1)).toMatchObject({ authenticated: false, authenticationRequired: true });
    await server.configure(DEFAULT_TELEMETRY_CONFIG);
    pending.send({ op: "query" });
    expect(await pending.next("query")).toMatchObject({ page: { entries: [] } });
    expect(server.snapshot().peers.at(-1)).toMatchObject({ authenticated: false, authenticationRequired: false });
  });

  it("paginates byte-limited catch-up while continuing live delivery", async () => {
    const server = await launch();
    const connection = server.connection()!;
    const payload = "x".repeat(500 * 1024);
    for (let i = 0; i < 5; i++) server.store.publish(topic, { payload }, { transport: "app" });
    const client = await websocket(connection);
    client.send({ op: "auth", token: connection.token }, { op: "subscribe", after: 0 });
    await client.next("authenticated");
    const { page } = await client.next("subscribed");
    expect(page.entries.map((entry: { seq: number }) => entry.seq)).toEqual([1, 2, 3, 4]);
    expect(page.nextCursor).toBe(4);
    await write(connection, "live");
    expect(await client.next("entry")).toMatchObject({ entry: { seq: 6, payload: "live" } });
    client.send({ op: "query", query: { order: "asc", cursor: page.nextCursor, through: page.through, epoch: page.epoch } });
    const remainder = await client.next("query");
    expect(remainder.page.entries.map((entry: { seq: number }) => entry.seq)).toEqual([5]);
  });
});
