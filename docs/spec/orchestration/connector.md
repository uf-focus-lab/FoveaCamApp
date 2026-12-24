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
{ "type": "invoke", "id": 1, "command": "manual-control.steer", "timeoutMs": 20000,
  "args": { "mode": "pixel", "value": { "x": 640, "y": 512 } } }
```

The `commands` messages say what the open app offers. `ConnectorEndpoint` in `app/lib/connector/endpoint.ts` is the call half of a client and has no dependencies outside `app/lib/connector`.

## Messages

| Message | Direction | Meaning |
| --- | --- | --- |
| `hello { name, kind }` | both | Who is speaking. A new `hello` with the same name replaces the old connection, which closes with code 4000; whatever the old one still sends is ignored. |
| `commands { peer, list }` | both | One provider's whole command list; it replaces the previous list. An empty list means nothing is offered. An accessory may omit `peer`: the list is always its own. |
| `invoke { id, command, args, timeoutMs? }` | both | Call a command. An accessory calls `<provider>.<command>`; it receives its own commands by their local name. |
| `progress { id, value }` | both | News from a running call, any number of times. |
| `result { id, value }` | both | The call succeeded. |
| `error { id, code, message }` | both | The call failed. `id: null` means the hub refused a message that starts no call: not a valid message, or an `invoke` whose `id` is still running. An `invoke` refused for another reason is answered under its own `id`. |
| `cancel { id }` | both | Stop the call. The provider still answers it with `result` or `error`, and that answer ends it. |

The sender of `invoke` chooses the `id`, so both sides may start at 1. Names are 1-64 letters, digits, `_` or `-`. Session names, `agent`, `user` and `foveacam` are reserved. `kind` is at most 64 characters, `description` and `unavailable` 1024 each. A message is at most 4 MiB; a larger one ends the connection.

A list entry is `{ name, description?, args?, result?, unavailable, moves? }`. `moves: true` says the command moves hardware; the popup asks before it runs one, and the hub does not restrict it. `unavailable` is `null` when the command can be called now, otherwise the reason it cannot. `args` is a JSON schema checked before the call is delivered; it may use `type` (one of `object`, `array`, `string`, `number`, `boolean`, `null`), `properties`, `required`, `additionalProperties`, `items`, `prefixItems`, `enum`, `const` and `anyOf`. An object rejects properties the schema does not name. Without `args`, or with `true`, anything is accepted. `result` is documentation in the same form.

**A command whose schema the hub cannot read is refused at registration with `bad_message`**, together with the rest of its list; the previous list stays. The message names the field. Refused are, among others:

- `{}` and any schema without `type`, `const` or `anyOf`: write `true` for "anything". `enum` needs a `type` beside it.
- Any other `type`, such as `integer`, or a list of types: use `anyOf`.
- An `array` without `items` or `prefixItems`.
- `const` or `enum` values that are objects or arrays, and `not`.
- More than 32 levels.

## Rules

- A command exists while its provider does: a session's while its window has it open, an accessory's while it is connected.
- A session name belongs to one app process: the one that sent its list last. Calls to the other process end with `app_closed`, and its closing changes nothing.
- One call per command runs at a time.
- Every `invoke` gets exactly one `result` or `error`.
- A caller waits 60 s unless it says otherwise with `timeoutMs`, up to 24 h.
- When a call times out, its caller cancels or leaves, or the operator cancels it in the popup, the caller is answered at once and the provider receives `cancel`.
- A command is free again only when its handler has returned. Until then a new call gets `busy`, so work that ignores `cancel` never runs twice. An accessory that never answers a cancelled call keeps that command busy until it disconnects.
- When a provider leaves, its commands vanish, calls to it fail and calls it made are cancelled.
- The hub pings every 10 s and drops an accessory that has been silent since the previous ping, or that leaves more than 16 MiB unread.

| Fault | Meaning |
| --- | --- |
| `unknown_command` | No provider offers this command now |
| `unavailable` | Offered but not callable now; the message is the provider's reason |
| `invalid_args` | The arguments do not match the schema |
| `busy` | The command is running, or was stopped and has not returned |
| `timeout` | No answer in time |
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
popup ─────── bridge ────┘       (main)     └─ WebSocket ───────── accessory command
```

## App commands

**A session offers only what it lists, and never lists a command that erases, writes a store or takes a file path.** `expose(state, telemetry)` in the session definition is that list: it returns `null` for a callable command and a reason for an unavailable one. A session without it offers nothing. It is evaluated at most every 100 ms after a state or telemetry change, so it must depend on nothing else. Schemas come from the contract's types. `moves` in the session definition names the commands that move hardware.

| Session | Offers | `moves` |
| --- | --- | --- |
| `calibrate-extrinsic` | `capture`, `findLimits`, `runZigzag`, `stopSequence` | `findLimits`, `runZigzag` |
| `controller` | `enable`, `disable` | `enable` |
| `manual-control` | `steer` | `steer` |
| `mirror-link` | `getConfig`, `setConfig`, `startScan`, `stopScan`, `capture`, `annotate` | `setConfig`, `startScan` |
| `multi-fovea` | `startRolling`, `updateRolling`, `stopRolling` | `startRolling`, `updateRolling` |

The app's own windows reach every command. So does an HTTP client with the bearer token on the [instance route](./agent-api.md#routes).

A handler's second argument carries `signal` and `progress` for connector calls. A session calls accessories with `s.connectors.invoke("strip.show", { seed: 7 }, { timeoutMs, signal, onProgress })`; `peers()` and `onPeers()` tell it what is connected. `s.connectors` is attached after sessions are built, so read it when it is used.

## Operation log

The log holds the last 2000 operations in memory: when, who, which command, arguments, outcome and duration. `who` is the accessory's or session's name, `agent` for HTTP clients and `user` for the popup. Agent operations that change something appear as `agent:launch`, `agent:patch-state`, `agent:execute` and so on; reads are not logged. Values over 4 KiB are replaced by `{ "omittedBytes": n }`; command names, error codes and error messages are cut after 1024 characters. The popup exports the log as JSON lines.

## Settings

| Setting | Values | Default |
| --- | --- | --- |
| Connector | on, off (remembered) | off |
| Scope | This Mac (127.0.0.1), LAN (0.0.0.0) | This Mac |
| Port | 0-65535; 0 picks a free port | 17420 |

The connector and the Agent API share one listener, so turning the connector off stops both. If a port cannot be opened, the previous listener stays and the state carries the error. `--agent-api` turns the connector on for that launch without changing the saved setting.

The titlebar state is `disabled` while nothing listens, `active` while an accessory is connected or for 10 s after an HTTP request, and `idle` otherwise.

## Security

The connector trusts the network it listens on.

| Access | What |
| --- | --- |
| Open to everyone who reaches the listener: no token, pairing, Host or Origin check | The WebSocket at `/connect`: calling and offering commands. Agent API discovery (`/agent/v1`, `openapi.json`, `apps`, `contracts`, `instances`, `commands`). Session state: snapshots, the event stream, and writing state (`PATCH …/state`). Commands a session or accessory lists. App launch. |
| Needs the Agent API's bearer token, an expected Host and an allowed Origin | Commands a session does not list, on the instance route only. `POST /agent/v1/execute/main` (JavaScript in main) and `POST /agent/v1/instances/{id}/request` (JavaScript in the app process, command patches, event hooks and the other low-level operations). |

Two risks remain while the connector is on:

1. **Any web page open in a browser on this Mac can use it, also with scope This Mac.** A page from the internet can try `127.0.0.1:17420`, and nothing here tells it apart from an accessory page. It could move the mirrors, change settings, save captures into the default save folder, and read what the app reports.
2. **With scope LAN, everyone on the network can do the same**, and the traffic is not encrypted.

Turn the connector off when no accessory is in use, and choose LAN only on a network where every device is trusted.
