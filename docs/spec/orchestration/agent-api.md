# Local Agent API

The Agent API is the HTTP side of the [connector](./connector.md). It shares the connector's listener, on/off switch, scope and port, and its commands go through the same dispatcher and operation log.

Discovery, state, listed commands and app launch need no token; the connector spec lists [what is open](./connector.md#security). **Trusted execution** (`/execute/main` and `/instances/{id}/request`) runs arbitrary code, patches and hooks. It is off at every launch until the user enables it, and needs `Authorization: Bearer <token>`, an expected Host, a loopback connection unless trusted LAN access was chosen, and an allowlisted Origin for browsers. Each enable generates a new 256-bit token. Keep it out of URLs and logs. A changed scope or port switches trusted execution off again.

Discovery reads app and instance state without activating cameras or sessions. Launch and command routes can acquire hardware. Requests that name an instance pin its immutable ID; a missing, draining or dead ID returns `410 stale_instance`.

## Routes

`GET /agent/v1` discovers the protocol, limits and execution contexts. `GET /agent/v1/openapi.json` describes the endpoints. `GET /agent/v1/apps` lists the app catalog; `GET /agent/v1/instances` lists current instance IDs. `POST /agent/v1/apps/{appId}/launch` opens an app and answers `{ appId, instance, ready, reason? }` once it is ready or has failed, or [a refusal by name](../application/windows.md#open).

`GET /agent/v1/instances/{id}/sessions` lists the app's session and the shared `controller`, `pipes` and `system`; another app's name answers `409 not_this_app`. Each is a snapshot: state, state revisions, telemetry, error/progress status, command names, and cached frame topics. `GET /agent/v1/instances/{id}/sessions/{session}` returns one snapshot. `GET /agent/v1/contracts` returns all schemas keyed by session name. The Electron build generates the contract asset using the TypeScript compiler and imported contract types, including command argument and result types. The generator visits every `defineSession`/`defineResourceSession` call with a literal name, so sessions defined outside a `contract.ts` are included, and each entry carries `session` and `source`; the runtime finds metadata by session name. `cmd()` is a phantom type carrier and contains no runtime type information: a bare `cmd()` takes a `null` argument, `cmd<A, R>()` types both. State typed through mapped types is writable. Unsupported JSON types are identified explicitly; unsupported state is read-only through HTTP. The server loads the asset on first use. Session snapshots omit the schemas.

`PATCH /agent/v1/instances/{id}/sessions/{session}/state` takes `{ "revision": 0, "patch": { "gains.kp": 0.2 } }`, a [state patch](./orchestrator-protocol.md#patch) by path; an object given whole stands for each of its values. `revision`, a whole number, is required: the one of the state you read. It answers with the snapshot and `set`, the values in force. **Base the next patch on the `revision` of the last answer**: the Agent has no identity between calls, so its own earlier patch counts as someone else's. Without `revision` the patch is `invalid`. State set by an operator's or a peer's command counts like a patch of theirs. Refusals: `400 invalid`, `409 stale` when one of the paths was set after `revision`, `422 refused` when the session did not take it, `409 refused` when a peer [claimed](./orchestrator-protocol.md#claims) one of the paths; none of them leaves a part of the patch behind.

`GET /agent/v1/commands` lists every command callable now, of the open app and of connected accessories. `POST /agent/v1/commands/{provider}.{command}` takes `{ "argument": ..., "ackMs": 2000, "doneMs": 60000 }` and returns the handler's actual result at completion; the limits are the [connector's](./connector.md#a-call). `POST /agent/v1/instances/{id}/sessions/{session}/commands/{command}` does the same for a pinned instance, and there the bearer token also reaches the commands the session [does not list](./connector.md#app-commands), such as `controller.formatStore`; those run with the 10-second deadline, cannot be cancelled and are logged as `agent:<session>.<command>`. A listed command exists while its session is open. Omit `argument` for `void` commands. Dropping the connection before the answer cancels the call. Connector faults map to 404 (`unknown_command`), 400 (`invalid_args`), 409 (`unavailable`, `cancelled`), 429 (`busy`), 504 (`no_ack`, `timeout`) and 410 (`peer_gone`, `app_closed`); a handler's own error is 422. BigInt values are JSON-encoded as `{ "$bigint": "123" }`; binary frame payloads are not an image download API.

With `?wait=ack` either command route answers `202 { "operation": "<id>" }` as soon as the command is acknowledged; a refusal has the same status as without it. A call that holds something ([`open`](./connector.md#messages)), such as a claim, is refused with `invalid_wait`: it lasts as long as its request. `GET /agent/v1/operations/{operation}` then returns `{ "status": "running" }`, `{ "status": "done", "value": ... }`, `{ "status": "done", "too_large": { "bytes": n } }` for a result over 2 MiB, or `{ "status": "error", "error": { "code", "message" } }`, and `DELETE` cancels the call and returns how it ended. The id is 128 random bits, so only the client that started the call can name it. A call sent with the valid bearer token also needs that token to be read or cancelled (`401`); any other operation needs none. The command keeps running after its client leaves, within `doneMs`. The last 32 ended operations keep their answer. A command the session does not list is never acknowledged, so there `wait=ack` answers `400 no_acknowledgement`.

`GET /agent/v1/instances/{id}/events` opens an SSE stream. Events are passive and bound to the selected instance, ending when the instance exits or the listener closes. Slow consumers are disconnected rather than queued indefinitely. Events include state, telemetry, status, patch revisions and hook errors. The fallback event ring holds at most 256 events/2 MiB; individual events above 128 KiB are replaced with an omission event. The ring records only while something reads events: from the first `events` request until 10 s after the last one, or until the Agent API is disabled. A gap signal tells clients to refresh a snapshot; a first read with `after: 0` reports one.

## Trusted execution and live patches

`POST /agent/v1/execute/main` takes `{ "code": "return ..." }` and executes trusted JavaScript in the main process. `POST /agent/v1/instances/{id}/request` accepts the `AgentOperation` union in `app/lib/agent/types.ts`. Examples:

```json
{ "kind": "execute", "code": "return api.session('manual-control').agentSnapshot()" }
```

```json
{ "kind": "patch-command", "session": "manual-control", "command": "steer", "revision": 0, "code": "return api.session('manual-control').state.zoom" }
```

Command patch bodies receive `api`, `argument`, and `context`; orchestrator execute bodies receive `api`. Existing attached renderer command dispatch resolves the current handler dynamically, so patches apply immediately. `remove-patch` with session/command and optional expected revision restores the original handler. Patches have independent monotonic revisions, including removals.

`patch-hook` takes name/session/code and optional expected revision. Hook bodies receive `api` and a state/telemetry/status/patch `event`. Hooks observe events without activating sessions, coalesce events while their previous call is running, and have a maximum of 32 registered names. `remove-hook` removes a named hook with an optional revision check. `patches` lists active command patches, event hooks and explicit cleanup names. `events` accepts an optional `after` cursor for passive polling.

The orchestrator `api` exposes `hub`, `session(name)`, and `registerCleanup(name, fn)`. Cleanup names are unique with a limit of 64. `cleanup` restores original command handlers, detaches hooks, and runs registered compensating callbacks. Disable/instance shutdown must invoke cleanup. All registered callbacks start before waiting, and the aggregate wait is bounded to 1.5 seconds; a hanging callback cannot strand later callbacks. Arbitrary state, filesystem, device, network, module and process side effects are not automatically rolled back. Already-running code may continue after cleanup or disable.

This is unsandboxed code with the same permissions as the host process. A request deadline stops waiting and does not cancel synchronous JavaScript/native work. Four trusted executions may remain in flight in each execution context (main or orchestrator). A response deadline or disable does not release an execution slot until its actual code settles. Orchestrator results are clone-checked and limited to 2 MiB before process transport; uncloneable results return a structured `result_not_cloneable` error. HTTP has a 128 KiB request-body limit, 2 MiB result limit, 16 pending requests, 8 SSE streams, and a 10-second response deadline for everything except commands, which wait for their own `ackMs` and `doneMs`. An execution timeout may mean side effects already happened; do not blindly retry non-idempotent actions.

## Main integration contract

`app/electron/agent-http.ts` exports `AgentHttpServer`, `agentOpenApi`, and `AGENT_API_VERSION`. Construct with `AgentAdapter` (`apps`, `instances`, `request`, optional `launch`, `execute`, `subscribe`), the listener binding and the `ConnectorHub`. `enable({port?, lan?, allowedOrigins?})` switches trusted execution on and is async; `disable()` closes trusted requests, invalidates credentials and requests cleanup from exact live IDs. `status()` is public safe status; `onStatus(listener)` returns an unsubscribe; `connection()` is private local credential material. Main must reject pending calls when their specific instance exits and must not retarget them. It must keep status/credentials separate in renderer IPC.

Orchestrator IPC takes `{type:'agent:request', id, operation}` and answers `{type:'agent:result', id, ok:true, value}` or `{type:'agent:result', id, ok:false, error:{code,message,status}}`. This channel carries authoritative results. Main must bound its pending IPC table and release requests on exit/disable. Session reads use `ServerSession` directly and never use a renderer cache or activation subscription.

## Enable trusted execution

Turn the connector on, then enable trusted execution from the connector item in any title bar and copy the connection descriptor. It applies to this launch only. Disabling it invalidates the token, restores managed patches and hooks and runs registered cleanups. It cannot undo arbitrary side effects of trusted code.

For an explicit command-line launch, pass `--agent-api`: it turns the connector and trusted execution on for that launch. Optional flags are `--agent-api-port=1234`, `--agent-api-host=127.0.0.1` or `--agent-api-host=0.0.0.0` (LAN, also for trusted execution), and repeated `--agent-api-origin=http://localhost:3000` for exact browser origins of trusted execution. Omitted flags leave the saved connector scope and port in place. Options without `--agent-api` fail validation. Dev relaunch strips these flags. Subsequent single-instance launches do not enable the running app.

While enabled, `<userData>/agent-connection.json` contains `{ "url": "http://127.0.0.1:<port>/agent/v1", "token": "...", "warning": "..." }`, created with mode `0600`. The file is removed on disable/normal exit and any stale file is removed at startup. The descriptor uses the local URL even for a LAN listener; remote clients must use the machine's trusted-network IPv4 address. Send the token in the `Authorization: Bearer` header. Never append it to the URL. Treat the descriptor and clipboard contents as credentials.

Main-process execution receives `api.app`, `api.manager` ([the window manager](../application/windows.md); its `openApp(id)` shows a refusal or a failure to the operator as a dialog and resolves, so code that must know passes `{ throwRefusal: true }`, which rejects with the reason and shows nothing), `api.instances()`, `api.instanceExits()` ([how app instances ended](../application/windows.md#exit-history)), `api.request(instanceId, operation)`, `api.invoke(command, argument)`, and `api.registerCleanup(name, fn)` (unique names, maximum 64). For example, `return api.instances()` returns immediately without activating hardware. Dynamic JavaScript imports and other host capabilities are unrestricted. Cleanup callbacks are compensating actions supplied by trusted code, not a security boundary.

## Disparity Scope's aim

The telemetry `aim` is where the scope is aimed now, in wide-frame px, also while the tracker moves it. The state `target` is where someone last pointed, null for the centre; patching it points the scope there, as a click does.

## MirrorLink direction controls

Edit a scan's direction through state: read `scan_profiles`, change
`scan_profiles.L.scan_axis_deg` or `scan_profiles.R.scan_axis_deg` (degrees,
normalized to (−180, 180]) and write the complete object with `setState`. Set
`scan_synced: false` for independent directions; while synced the Left profile
applies to both eyes. `steer` aims both eyes from the wide view, `steerEye` one.
