# External Telemetry API

Telemetry runs on the [connector](./connector.md) listener, which is off until the connector is turned on. Topic history remains available while app sessions and utility windows open and close, and across listener rebinds. A new FoveaCam launch starts a new in-memory history epoch. The same listener serves the [Agent API](./agent-api.md) at `/agent/v1`.

## Connect

The connector settings choose the scope and port; the default is `127.0.0.1:17420`. The Telemetry utility exposes the selected port, connection details, active WebSocket peers, and recent traffic. In its settings, `0` selects a free port. Allow LAN access to bind all IPv4 interfaces and use the FoveaCam host's LAN IPv4 address when connecting remotely. The network connection is plain HTTP or WebSocket.

Copy the connection descriptor from the Telemetry utility or read `<userData>/telemetry-connection.json`. It contains `httpUrl`, `wsUrl`, `trustLan`, and a stable installation `serverId`. A successful rebind can change the URLs. Use `serverId` to look up the client key for that FoveaCam installation after reconnecting.

**Trust LAN** defaults to on and skips authentication for every connection that reaches the listener. Turn it off to require local pairing and proof of the client private key for all connections, including loopback. **LAN access** independently controls whether the listener accepts connections from other devices. Telemetry accepts browser requests and WebSockets from any origin.

Trusted descriptors also include the fixed `token` value `trusted-lan` for older BlinkCode WebUIs that require this field and a WebSocket `auth` acknowledgement. The marker is public and grants no access when Trust LAN is off. Protected descriptors contain no token.

Saved **All requests** token settings migrate to Trust LAN off and require new client pairing. Saved **LAN only** and **Off** settings migrate to Trust LAN on.

Browser pairing uses Web Crypto in a secure browser context such as HTTPS or `localhost`. Browsers may also restrict connections to a local network or to an insecure WebSocket from an HTTPS page. Use HTTPS and WSS when carrying telemetry over an untrusted network. The desktop listener serves plain HTTP and WebSocket. See the [BlinkCode publisher contract](./external-telemetry-consumers.md#blinkcode-strip-pattern) for a physical LED-pattern example.

## Pair a client

When Trust LAN is off, generate a persistent RSA key pair for this client and FoveaCam installation. Keep the private key on the client. Browser clients can store a nonextractable Web Crypto private key in IndexedDB. Encode the public key as unpadded base64url DER SubjectPublicKeyInfo (SPKI). FoveaCam accepts RSA moduli of 2048–4096 bits with public exponent 65537. The client ID and displayed fingerprint are the unpadded base64url SHA-256 digest of those same DER bytes.

The following paths are relative to the HTTP host in `httpUrl`. POST bodies use `application/json`.

| Method and path | Request and response |
| --- | --- |
| `GET /telemetry/_auth/v1/info` | Returns `{version:1, serverId, trustLan}` without requiring a session. Check `serverId` against the copied descriptor or the client’s pinned installation ID before signing. |
| `POST /telemetry/_auth/v1/pair` | Send `{name, publicKey}`. Returns `{state:"pending", clientId}` for a request awaiting local approval, or `{state:"paired", clientId}` for an already approved key. Pending requests expire after five minutes. The name has 1–80 visible characters. |
| `POST /telemetry/_auth/v1/challenge` | Send `{clientId}`. An approved client receives `{challengeId, serverId, purpose:"session", clientId, nonce, expiresAt}`. A 403 `pairing_pending` means approval is pending. A 403 `client_unpaired` means the request was rejected, expired, revoked, or never made. Polling this endpoint leaves the queue unchanged. |
| `POST /telemetry/_auth/v1/session` | Send `{challengeId, signature}` with the unpadded base64url RSA-PSS proof. Returns `{token, expiresAt}`. Use a fresh challenge for each attempt. |

Approve the request in FoveaCam’s **Clients** tab after comparing the name and fingerprint with the client. FoveaCam saves only the public key and approval metadata. Approval survives a listener change or application restart. Click **Revoke** to remove one client’s approval, invalidate its sessions, and close its WebSockets.

The signature covers the UTF-8 encoding of the following compact JSON array. `expiresAt` is an integer Unix timestamp in milliseconds. Sign using RSA-PSS with SHA-256 and a 32-byte salt.

```ts
const {serverId, purpose, clientId, challengeId, nonce, expiresAt} = challenge;
const message = new TextEncoder().encode(JSON.stringify([
  "FoveaCam telemetry authentication v1", serverId, purpose, clientId,
  challengeId, nonce, expiresAt,
]));
const signature = await crypto.subtle.sign({name: "RSA-PSS", saltLength: 32}, privateKey, message);
```

Challenges expire after one minute and are consumed by the first proof attempt. Sessions expire after five minutes and exist only in memory. A session authenticates access to every telemetry topic. The client uses its saved key to obtain a fresh session without repeating approval. In Trust LAN mode use telemetry directly. The three authentication POST endpoints report `pairing_disabled` while that mode is active.

From a source checkout, run `node app/scripts/telemetry-browser/serve.mjs` and open the printed loopback URL to try pairing and publishing with a browser. The client implementation in `app/lib/telemetry/browser-client.ts` provides `connectTelemetryBrowser(descriptor, options)`, `fetchTopic`, and `openTopic`. It uses IndexedDB for the private key and acquires fresh sessions for REST or new sockets as needed.

## Entries and history

A topic uses one or more slash-separated segments such as `blinkcode/strip/206ef13165a4`. Each segment starts with an ASCII letter or digit and can include dots, dashes and underscores. Segments can be up to 64 characters and the full topic up to 240 characters. Topic names are case-sensitive.

Publish an envelope with `payload` containing JSON. Add optional `metadata` for publisher claims such as a board ID, and optional `publishedAt` for the publisher's integer Unix time in milliseconds. The server assigns `epoch`, `seq`, `topic`, `receivedAt` (Unix milliseconds) and `source`. Source identifies the transport and includes the peer address, browser origin, WebSocket connection ID or app instance ID when available. Paired publishers also have server-assigned `source.clientId` and `source.clientName`. Publishers supply their own metadata and timestamps. Sequence orders publication and clear events within the epoch.

The store retains up to 256 entries per topic, 4,096 entries or 32 MiB across topics, and 128 topic histories. It evicts the oldest entries when the count or byte budget is reached. Each canonical entry and inbound message is capped at 512 KiB. A query page is constrained to 2 MiB and 256 entries. When the store reuses an empty history slot, it advances a shared loss watermark. Queries for unknown or newly created topics can then report a possible gap, even when the requested topic had no earlier entries.

## REST

Use the descriptor's `httpUrl` as the base. When Trust LAN is off, send `Authorization: Bearer <session token>`. Browsers can send an unauthenticated `OPTIONS` preflight for the allowed methods and headers.

| Method and path | Effect |
| --- | --- |
| `GET /telemetry/` | Returns protocol version, topics, retention and limits, and supported REST and WebSocket operations. |
| `HEAD /telemetry/<topic>` | Returns 200 if the topic has retained entries and 404 if it is empty. |
| `GET /telemetry/<topic>` | Returns a history page. Add `view=latest` to get only the newest matching entry, or 404 if there is no match. |
| `POST /telemetry/<topic>` | Appends an immutable entry from an `application/json` envelope and returns it with status 201. |
| `DELETE /telemetry/<topic>` | Clears retained entries and sends current subscribers a clear event. Returns the clear epoch and sequence. |

History defaults to newest first with a limit of 50. Use `order=asc` for oldest first, `limit` to cap entries, and `after` to exclude sequence numbers at or below a position. For example, `GET /telemetry/blinkcode/strip/206ef13165a4?view=latest` retrieves the newest retained strip pattern. A history response contains `entries`, a `topic` summary and `epoch`, `through`, `nextCursor` and `gap` fields. Pass `nextCursor` as `cursor` to advance in the same order. Carry the first page's `epoch` and `through` forward to exclude newer publications. The watermark does not retain evicted or cleared entries. A true `gap` reports that the requested range may have lost history. The topic summary records its oldest and latest retained sequences and `droppedThrough` while the topic history is known.

To filter, URL-encode a JSON array in the `where` query parameter. Each filter addresses an exact own-property path in the canonical entry. Supply all required comparisons in one array:

```json
[
  { "path": ["metadata", "boardId"], "op": "eq", "value": "rig-a" },
  { "path": ["publishedAt"], "op": "exists" }
]
```

The comparison operators are `exists`, `eq`, `ne`, `lt`, `lte`, `gt`, and `gte`. Each comparison requires an existing property. Ordering requires two numbers or two strings, with no type conversion.

Errors contain `{"error":{"code":"…","message":"…"}}`. Common statuses are 400 for malformed input, 401 for a missing or invalid session, 403 for a disallowed Host or peer or an unpaired client, 404 for an unavailable latest entry, 409 for an epoch mismatch, 413 for limits on input size, 415 for an invalid content type, 429 when a capacity limit is reached, and 431 for excess HTTP headers.

## WebSocket JSONL

Append a topic to the descriptor's `wsUrl`. Send text messages containing one to 64 complete JSON lines. A final newline is optional. When Trust LAN is off, send `auth` with a current session token as the first record within five seconds of connecting. The socket then remains associated with its paired client beyond the token’s expiration. Revoking the client closes its active sockets with code 1008. Anonymous peers can send operations immediately when Trust LAN is on. Turning Trust LAN off closes existing anonymous connections with code 1008. Binary WebSocket messages are rejected. A client can authenticate and subscribe in one frame.

```jsonl
{"op":"auth","id":"a","token":"<session token>"}
{"op":"subscribe","id":"s"}
```

Every server message is one newline-terminated JSON record. Optional request IDs are strings of up to 128 characters or safe integers, and successful replies echo the ID. Subscription notifications have no request ID.

| Request | Reply or behavior |
| --- | --- |
| `{"op":"auth","token":"…"}` | `authenticated` with the topic and current epoch. In Trust LAN mode the acknowledgement supports legacy clients and the socket remains anonymous. |
| `{"op":"publish","payload":{},"metadata":{},"publishedAt":123}` | `published` with the committed `entry`. Existing subscribers, including the publisher if subscribed, receive an independent `entry` notification. |
| `{"op":"query","query":{"order":"desc","limit":5}}` | `query` with a `page` using the REST history fields. |
| `{"op":"subscribe"}` | `subscribed` with the current epoch and watermark. Subsequent publication notifications carry an `entry`. |
| `{"op":"subscribe","after":100,"epoch":"…","where":[…]}` | Replaces the current subscription. If `after` is supplied, the reply includes an ascending catch-up `page` with the same filter applied to subsequent entries. |
| `{"op":"unsubscribe"}` | `unsubscribed`. The socket can continue to publish or query. |

A clear publishes `{"op":"clear","epoch":"…","seq":123,"topic":"…"}` to every subscriber of that topic. Remove any local latest value on clear. Reconnect and start a new local history on epoch mismatch. A subscription starts receiving live entries as soon as its acknowledgement is sent, even if the catch-up page is truncated. Continue catch-up with `query` using the page's `nextCursor`, `epoch` and `through`, and merge live and historical entries by epoch and sequence. Use the gap flag to handle retention loss. Errors use `{"op":"error","id":"…","error":{"code":"…","message":"…"}}`.

The service allows up to 32 WebSocket peers and disconnects peers that exceed the send queue budget. After disconnection, use the last sequence processed to request catch-up. The utility logs receive and transmit operations, recent JSON details within a byte budget, and peer metadata. It redacts authentication records.
