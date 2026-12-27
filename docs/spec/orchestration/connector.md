# Accessory connector

> Source of truth: `app/lib/connector/` (messages, call endpoint, dispatcher, log),
> `app/electron/connector-hub.ts` (the hub in main), `app/orchestrator/connector-link.ts` (sessions).

The connector lets an accessory call commands of the open app, and lets the app call commands of the accessory. An accessory is any program that opens a WebSocket, such as the BlinkCode strip page or the TriStepper pan-tilt page. HTTP clients use the same commands through the [Agent API](./agent-api.md).

## Connect

Open `ws://<host>:17420/connect` and send one JSON object per message. The first message is `hello`. FoveaCam answers with its own `hello`, then one `commands` message per provider that already exists.

```json
{ "type": "hello", "name": "strip", "kind": "led-strip" }
{ "type": "commands", "list": [
  { "name": "show", "description": "Show a random pattern", "unavailable": null,
    "args": { "type": "object", "properties": { "seed": { "type": "number" } }, "required": ["seed"] } }
] }
{ "type": "invoke", "id": 1, "command": "manual-control.steer", "doneMs": 20000,
  "args": { "mode": "pixel", "value": { "x": 640, "y": 512 } } }
```

FoveaCam answers `{ "type": "ack", "id": 1 }` once the command runs and `{ "type": "done", "id": 1, "value": null }` when it has finished.

The `commands` messages say what the open app offers. `ConnectorEndpoint` in `app/lib/connector/endpoint.ts` is the call half of a client and has no dependencies outside `app/lib/connector`.

## Dialled peers {#dial}

Source: `app/electron/connector-dialer.ts`

**The app dials the peers it is told to; a dialled peer is the same as one that dialled in.** It has the same session, commands and rights. The addresses come from the setting `dial` and from the [TeleCanvas](./orchestrator-runtime.md#telecanvas) setting. `tv:8100`, `http://tv:8100/` and `ws://tv:8100/connect` are one address; one with a user name or password is refused.

- On a connection the app opened, both sides may send `hello` at once; the app sends its lists after the peer's.
- The app dials only while the connector is on; switching it off closes the connections.
- A dial that failed or was closed is tried again after 1 s, then twice as long each time, at most 30 s.
- A dial whose name was taken by another peer waits until that name is free: `replaced`.
- `connector:dial` in the operation log records each new outcome, not each try.

| Dial fault | Meaning |
| --- | --- |
| `unreachable` | No connection within 5 s, or refused |
| `not_a_connector` | The server refuses `/connect` or does not speak this protocol |
| `no_hello` | Connected, but silent for 5 s |
| `bad_name` | The peer's name is reserved |
| `replaced` | Another peer with the same name took over |
| `closed` | The peer closed the connection |

## Messages

| Message | Direction | Meaning |
| --- | --- | --- |
| `hello { name, kind }` | both | Who is speaking. A new `hello` with the same name replaces the old connection, which closes with code 4000; whatever the old one still sends is ignored. |
| `commands { peer, list }` | both | One provider's whole command list; it replaces the previous list. An empty list means nothing is offered. An accessory may omit `peer`: the list is always its own. |
| `invoke { id, command, args, ackMs?, doneMs? }` | both | Call a command. An accessory calls `<provider>.<command>`; it receives its own commands by their local name. |
| `ack { id }` | both | The provider has the call and its handler has started. |
| `progress { id, value }` | both | News from a running call, any number of times between `ack` and completion. |
| `done { id, value }` | both | The call succeeded: the delayed confirmation. |
| `error { id, code, message }` | both | Before `ack` the call was refused, after it the command failed. `id: null` means the hub refused a message that starts no call: not a valid message, or an `invoke` whose `id` is still running. An `invoke` refused for another reason is answered under its own `id`. |
| `cancel { id }` | both | Stop the call. The provider still answers it with `done` or `error`, and that answer ends it. |

The sender of `invoke` chooses the `id`, so both sides may start at 1. Names are 1-64 letters, digits, `_` or `-`. Session names, `agent`, `user`, `operator`, `session`, `target` and `foveacam` are reserved, in any case. `kind` is at most 64 characters, `description` and `unavailable` 1024 each. A message is at most 4 MiB; a larger one ends the connection.

A list entry is `{ name, description?, args?, result?, unavailable, moves?, open? }`. `open: true` is a command whose call stands for something held, such as a [claim](./orchestrator-protocol.md#claims): several calls of it run at a time, and it has no completion limit unless the caller gives one. `moves: true` says the command moves hardware; the Connector window asks before it runs one, and the hub does not restrict it. `unavailable` is `null` when the command can be called now, otherwise the reason it cannot. `args` is a JSON schema checked before the call is delivered; it may use `type` (one of `object`, `array`, `string`, `number`, `boolean`, `null`), `properties`, `required`, `additionalProperties`, `items`, `prefixItems`, `enum`, `const` and `anyOf`. An object rejects properties the schema does not name. Without `args`, or with `true`, anything is accepted. `result` is documentation in the same form.

**A command whose schema the hub cannot read is refused at registration with `bad_message`**, together with the rest of its list; the previous list stays. The message names the field. Refused are, among others:

- `{}` and any schema without `type`, `const` or `anyOf`: write `true` for "anything". `enum` needs a `type` beside it.
- Any other `type`, such as `integer`, or a list of types: use `anyOf`.
- An `array` without `items` or `prefixItems`.
- `const` or `enum` values that are objects or arrays, and `not`.
- More than 32 levels.

## A call

```text
caller                    hub                     provider
  │ invoke ───────────────▶│ check, invoke ────────▶│
  │                        │                        │ handler starts
  │◀────────────────── ack │◀────────────────── ack │   within ackMs, else no_ack
  │◀───────────── progress │◀───────────── progress │
  │◀───────── done / error │◀───────── done / error │   within doneMs, else timeout
```

- Every `invoke` gets one `ack` or one refusal within `ackMs` (default 2 s), else it fails `no_ack` and is cancelled.
- A refusal, an `error` instead of the `ack`, is the negative acknowledgement, and it is final.
- An acknowledged `invoke` gets exactly one `done` or `error`; `doneMs` (default 60 s, longer for long actions, 0 = no limit) bounds it, else it fails `timeout` and is cancelled.
- The hub never acknowledges for a provider: it relays the provider's own `ack`, so an `ack` means the provider has the call.
- `progress` before the `ack` and a repeated `ack`, `done` or `error` are ignored; a `done` without an `ack` fails the call with `no_ack`.
- `doneMs` starts at the `ack`. Both limits are at most 24 h, and the hub keeps them.
- A command run from the Connector window has no completion limit (`doneMs: 0`): the operator stops it.

An accessory page that uses `ConnectorEndpoint` or the browser client sends `ack` by calling its handler; the handler itself knows nothing of it.

## Rules

- A command exists while its provider does: a session's while its window has it open, an accessory's while it is connected.
- A session name belongs to one app process: the one that sent its list last. Calls to the other process end with `app_closed`, and its closing changes nothing.
- One call per command runs at a time, except for `open` commands; one caller has at most 8 `open` calls.
- A session is told who calls: the operator, the Agent or a peer by its connection's name, whatever the message says.
- When a call runs out of time, its caller cancels or leaves, or the operator cancels it in the Connector window, the caller is answered at once and the provider receives `cancel`.
- A command is busy from the `invoke` the hub delivers until its handler has returned. Until then a new call gets `busy`, also after `no_ack` or `timeout`, so work that ignores `cancel` never runs twice. An accessory that never answers a cancelled call keeps that command busy until it disconnects.
- When a provider leaves, its commands vanish, calls to it fail and calls it made are cancelled.
- The hub pings every 10 s and drops an accessory that has been silent since the previous ping, or that leaves more than 16 MiB unread.

| Fault | Meaning |
| --- | --- |
| `unknown_command` | No provider offers this command now |
| `unavailable` | Offered but not callable now; the message is the provider's reason |
| `invalid_args` | The arguments do not match the schema |
| `busy` | The command is running, or was stopped and has not returned |
| `no_ack` | The provider did not acknowledge in time; whether it has the call is unknown |
| `timeout` | Acknowledged, but not completed in time |
| `cancelled` | The caller cancelled or left, or the operator cancelled |
| `peer_gone` | The accessory disconnected before it answered |
| `app_closed` | The session closed before it answered |
| `bad_message`, `bad_name` | The hub refused the message or name |
| `failed` | The handler failed without a code of its own |

A handler that throws an error with a string `code` passes that code to the caller.

## Calls

Main owns the hub, so accessories, the log and the settings outlive every app process. Each participant, an accessory or one session, has a `ConnectorEndpoint` at both ends of its connection. All calls go through `ConnectorDispatcher.invoke`, which looks the command up, checks it and records it.

```text
accessory ── WebSocket ──┐
HTTP client ─ /agent/v1 ─┤ dispatcher + log ── process messages ── session command
window ────── bridge ────┘       (main)     └─ WebSocket ───────── accessory command
```

## App commands

**A session offers only what it lists, and never lists a command that erases, writes a store or takes a file path.** `expose(state, telemetry)` in the session definition is that list: it returns `null` for a callable command and a reason for an unavailable one. A session without it offers nothing. It is evaluated at most every 100 ms after a state or telemetry change, so it must depend on nothing else. Schemas come from the contract's types. `moves` in the session definition names the commands that move hardware.

| Session | Offers | `moves` |
| --- | --- | --- |
| `calibrate-distortion` | `follow` | `follow` |
| `calibrate-drift` | `follow`, `selfCalibrate`, `stopSequence`, `getDrift` | `follow`, `selfCalibrate` |
| `calibrate-extrinsic` | `follow`, `capture`, `findLimits`, `runZigzag`, `stopSequence` | `follow`, `findLimits`, `runZigzag` |
| `calibrate-rig` | `start`, `stop`, `nextPlacement`, `status` | `start` |
| `controller` | `enable`, `disable` | `enable` |
| `manual-control` | `steer` | `steer` |
| `mirror-link` | `getConfig`, `setConfig`, `startScan`, `stopScan`, `capture`, `annotate` | `setConfig`, `startScan` |
| `multi-fovea` | `startRolling`, `updateRolling`, `stopRolling` | `startRolling`, `updateRolling` |

Main itself offers `target` while a [TeleCanvas display](../application/calibration.md#target-display) is connected.

The Connector window reaches every command; Settings and app windows only the calibration target's. So does an HTTP client with the bearer token on the [instance route](./agent-api.md#routes).

A handler's second argument carries `signal` and `progress` for connector calls. A session calls accessories with `s.connectors.invoke("strip.show", { seed: 7 }, { ackMs, doneMs, signal, onAck, onProgress })`, which resolves at completion. `s.connectors.request(…)` takes the same arguments and returns `{ acked, done, cancel() }`, two promises for a caller that acts between the phases; the browser client has both too. `peers()` and `onPeers()` tell it what is connected. `s.connectors` is attached after sessions are built, so read it when it is used.

## Operation log

The log holds the last 2000 operations in memory: when, who, which command, arguments, status, outcome and times. The status goes from `sent` to `acked`, while the handler runs, to `done` or `error`; a refused call goes from `sent` to `error`. `ackedAfterMs` is the time to the `ack`, `durationMs` the time to the end, both from the request. `who` is the accessory's or session's name, `agent` for HTTP clients and `user` for the app's own windows. Agent operations that change something appear as `agent:launch`, `agent:patch-state`, `agent:execute` and so on; reads are not logged. Values over 4 KiB are replaced by `{ "omittedBytes": n }`; command names, error codes and error messages are cut after 1024 characters. The Connector window exports the log as JSON lines.

## Settings

| Setting | Values | Default |
| --- | --- | --- |
| Connector | on, off (remembered) | off |
| Scope | This Mac (127.0.0.1), LAN (0.0.0.0) | This Mac |
| Port | 0-65535; 0 picks a free port | 17420 |
| Dial | At most 16 addresses of peers | none |

The connector and the Agent API share one listener, so turning the connector off stops both. If a port cannot be opened, the previous listener stays and the state carries the error. `--agent-api` turns the connector on for that launch without changing the saved setting.

The titlebar state is `disabled` while nothing listens, `active` while an accessory is connected or for 10 s after an HTTP request, and `idle` otherwise.

## Security

The connector trusts the network it listens on.

| Access | What |
| --- | --- |
| Open to everyone who reaches the listener: no token, pairing, Host or Origin check | The WebSocket at `/connect`: calling and offering commands. Agent API discovery (`/agent/v1`, `openapi.json`, `apps`, `contracts`, `instances`, `commands`). Session state: snapshots, the event stream, and writing state (`PATCH …/state`). Commands a session or accessory lists. App launch. |
| Open to whoever holds the operation's id, 128 random bits given only to the caller | `GET` and `DELETE /agent/v1/operations/{operation}`: reading or cancelling a call started with `?wait=ack`. If the bearer token was sent with that call, they need the token too. |
| Needs the Agent API's bearer token, an expected Host and an allowed Origin | Commands a session does not list, on the instance route only. `POST /agent/v1/execute/main` (JavaScript in main) and `POST /agent/v1/instances/{id}/request` (JavaScript in the app process, command patches, event hooks and the other low-level operations). |

Two risks remain while the connector is on:

1. **Any web page open in a browser on this Mac can use it, also with scope This Mac.** A page from the internet can try `127.0.0.1:17420`, and nothing here tells it apart from an accessory page. It could move the mirrors, change settings, save captures into the default save folder, and read what the app reports.
2. **With scope LAN, everyone on the network can do the same**, and the traffic is not encrypted.

A dialled peer gets what an accessory gets, and no token. Dial only addresses you trust.

Turn the connector off when no accessory is in use, and choose LAN only on a network where every device is trusted.
