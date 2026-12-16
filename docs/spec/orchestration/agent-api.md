# Trusted local Agent API v1

The Agent routes share the [Telemetry HTTP listener](./telemetry.md). Agent access is disabled at launch until the user explicitly enables it. The default listener binds IPv4 loopback on an ephemeral port. The listener port and LAN binding are configured in Telemetry, and Agent LAN access also requires a separate opt-in each launch. Each enable generates a new 256-bit bearer credential. The Telemetry bearer has its own value and permissions. Keep both credentials out of URLs and logs.

Agent requests use `Authorization: Bearer <token>`. Requests must use an expected Host and connect from loopback unless Agent LAN access is enabled. Browser clients need an exact allowlisted Origin specific to the Agent API. Discovery reads app and instance state without activating cameras or sessions. Launch and command routes are explicit actions and can acquire hardware. Requests pin an immutable live instance ID. A missing, draining, or dead ID returns `410 stale_instance`.

## Routes

`GET /agent/v1` discovers the protocol, limits and execution contexts. `GET /agent/v1/openapi.json` describes the endpoints. `GET /agent/v1/apps` lists the app catalog; `GET /agent/v1/instances` lists current instance IDs. `POST /agent/v1/apps/{appId}/launch` explicitly opens an app through WindowManager.

`GET /agent/v1/instances/{id}/sessions` lists passive authoritative session snapshots, state revisions, telemetry, error/progress status, command names, and cached frame topics. `GET /agent/v1/instances/{id}/sessions/{session}` returns one snapshot. `GET /agent/v1/contracts` returns all schemas keyed by session name. The Electron build generates the contract asset using the TypeScript compiler and imported contract types, including command argument and result types. The generator visits every `defineSession`/`defineResourceSession` call with a literal name, so sessions defined outside a `contract.ts` are included, and each entry carries `session` and `source`; the runtime finds metadata by session name. `cmd()` is a phantom type carrier and contains no runtime type information: a bare `cmd()` takes a `null` argument, `cmd<A, R>()` types both. State typed through mapped types is writable. Unsupported JSON types are identified explicitly; unsupported state is read-only through HTTP. The server loads the asset on first use. Session snapshots omit the schemas.

`PATCH /agent/v1/instances/{id}/sessions/{session}/state` takes `{ "revision": 0, "patch": { "zoom": 12 } }`. It validates every supplied field before mutation and returns the authoritative snapshot and new revision. A stale revision fails with `409 revision_conflict`. Watcher errors are returned with the resulting revision; watcher side effects cannot be undone. Renderer fire-and-forget state behavior remains compatible.

`POST /agent/v1/instances/{id}/sessions/{session}/commands/{command}` takes `{ "argument": ... }`, validates the argument against the generated schema and returns the handler's actual result or error. Omit argument for `void` commands. No result is invented from a renderer cache. BigInt values are JSON-encoded as `{ "$bigint": "123" }`; binary frame payloads are not an image download API.

`GET /agent/v1/instances/{id}/events` opens an SSE stream with bearer authentication in the request header. Events are passive and bound to the selected instance, ending on disable/instance exit. Slow consumers are disconnected rather than queued indefinitely. Events include state, telemetry, status, patch revisions and hook errors. The fallback event ring holds at most 256 events/2 MiB; individual events above 128 KiB are replaced with an omission event. A gap signal tells clients to refresh a snapshot.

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

This is unsandboxed code with the same permissions as the host process. A request deadline stops waiting and does not cancel synchronous JavaScript/native work. Four trusted executions may remain in flight in each execution context (main or orchestrator). A response deadline or disable does not release an execution slot until its actual code settles. Orchestrator results are clone-checked and limited to 2 MiB before process transport; uncloneable results return a structured `result_not_cloneable` error. HTTP has a 128 KiB request-body limit, 2 MiB result limit, 16 pending requests, 8 SSE streams, and a 10-second response deadline. An execution timeout may mean side effects already happened; do not blindly retry non-idempotent actions.

## Main integration contract

`app/electron/agent-http.ts` exports `AgentHttpServer`, `agentOpenApi`, and `AGENT_API_VERSION`. Construct with `AgentAdapter` (`apps`, `instances`, `request`, optional `launch`, `execute`, `subscribe`). `enable({port?, lan?, allowedOrigins?})` is explicit and async; `disable()` closes connections, invalidates credentials and requests cleanup from exact live IDs. `status()` is public safe status; `onStatus(listener)` returns an unsubscribe; `connection()` is private local credential material. Main must reject pending calls when their specific instance exits and must not retarget them. It must keep status/credentials separate in renderer IPC.

Orchestrator IPC takes `{type:'agent:request', id, operation}` and answers `{type:'agent:result', id, ok:true, value}` or `{type:'agent:result', id, ok:false, error:{code,message,status}}`. This channel carries authoritative results. Main must bound its pending IPC table and release requests on exit/disable. Session reads use `ServerSession` directly and never use a renderer cache or activation subscription.

## Enable and connect

Use the **Agent ○** button in any title bar to open settings in that window. Enable applies to this launch only. Choose a port (`0` selects a free port), optionally allow LAN binding, then explicitly copy the connection descriptor. The button shows **Agent ●** while enabled; the panel shows the actual bind address and port. **Disable and clean up** closes connections, invalidates the credential, restores managed patches/hooks and runs registered cleanups. It cannot undo arbitrary trusted code side effects.

For an explicit command-line launch, pass `--agent-api`. Optional flags are `--agent-api-port=1234`, `--agent-api-host=127.0.0.1` (default) or `--agent-api-host=0.0.0.0` (LAN), and repeated `--agent-api-origin=http://localhost:3000` for exact browser origins. An explicit port or host flag overrides the shared listener for that launch. Omitted flags leave the saved Telemetry binding in place. Agent itself requires a loopback peer unless the LAN host flag is explicit. Browser origins are denied by default. Options without `--agent-api` fail validation. Dev relaunch strips these flags, so restored windows cannot re-enable the listener. Subsequent single-instance launches do not enable the running app.

While enabled, `<userData>/agent-connection.json` contains `{ "url": "http://127.0.0.1:<port>/agent/v1", "token": "...", "warning": "..." }`, created with mode `0600`. The file is removed on disable/normal exit and any stale file is removed at startup. The descriptor uses the local URL even for a LAN listener; remote clients must use the machine's trusted-network IPv4 address. Send the token in the `Authorization: Bearer` header. Never append it to the URL. Treat the descriptor and clipboard contents as credentials.

Main-process execution receives `api.app`, `api.manager`, `api.instances()`, `api.request(instanceId, operation)`, and `api.registerCleanup(name, fn)` (unique names, maximum 64). For example, `return api.instances()` returns immediately without activating hardware. Dynamic JavaScript imports and other host capabilities are unrestricted. Cleanup callbacks are compensating actions supplied by trusted code, not a security boundary.

## MirrorLink direction controls

The obsolete `mirror-link.setAxis(pixel)` command and `axis_handle_px` telemetry
field have been removed. Read the current state, then use `setState` with a complete
`scan_profiles` object and edit `scan_profiles.L.scan_axis_deg` or
`scan_profiles.R.scan_axis_deg` (degrees, normalized to (−180, 180]). Set
`scan_synced:false` for independent directions; while synced, the Left profile is
canonical and its edits apply to both eyes. The renderer uses the scan compass
for this same state path. Wide-view `steer` and per-eye `steerEye` remain aiming
commands.
