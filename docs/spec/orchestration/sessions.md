# Sessions, contracts, and resource scopes

> Source of truth: `app/lib/orchestrator/protocol.ts` (contracts + Channel),
> `app/orchestrator/runtime.ts` (ServerSession + Hub),
> `app/orchestrator/resource-session.ts` (ResourceScope),
> `app/orchestrator/store-hub.ts` + `app/lib/store.ts`,
> `app/lib/orchestrator/client.ts` (renderer client).

## 1. The model

Every feature is an **orchestrator session** speaking a typed **contract**:

- **Contract** (`defineContract` in a module's `contract.ts`): declares
  `state` (client-writable key/values, echoed to peers), `telemetry`
  (server-published), `frames` (named frame topics), and `commands`
  (request/response). Contracts are renderer- and orchestrator-safe,
  Vue-free — they ARE the wire schema; the HMR boundary treats them as
  protocol (`processes.md` §5).
- **ServerSession** (orchestrator): owns the implementation. The app's session and the
  shared `pipes`, `system` and `controller` register with the **Hub**, which attaches every incoming client channel to
  every session and routes which views observe which session.
- **Renderer client** (`useSession(contract, name)` in
  `lib/orchestrator/client.ts`): reactive state/telemetry mirrors, `call()`
  for commands, `frame()` refs for frame topics.

Notable channel semantics:

- **Every subscriber is seeded.** Each `useSession`, `useSessionStatus` or
  `usePipeView` in a window gets the current state, telemetry and status once,
  however late it mounts, on `topic.seed(session, scope)`. The window's other
  views see no repeat. A local edit newer than the seed stands, and credited
  streams follow with their own first value. A subscriber without a scope is
  seeded on the live topics when its channel first subscribes.
- **`hardware: true`** in a contract marks a session that opens cameras.
  The hub ends exactly these before an app switch and at process end.
- **Frame topics** gate on declared interest and coalesce under backpressure
  (latest-wins); a cached last payload replays to a late subscriber (V4) so
  one-shot topics (capture results) are not lost by open-after-publish.
- **State writes** are told to every window, the writer's too, which shows its own newest edit
  [until the answer](./orchestrator-protocol.md#client).
- **A subscription only observes** (V12): no window starts or stops a session by looking at it.

### The visit {#visit}

**A process serves one app: MAIN forks it with the app's id (`FOVEA_APP`), and it builds that app's
session alone.** Asking it for another app's session answers `not_this_app`. The session is imported and
built without an await, so nothing MAIN sent since the fork can be missed.

**The visit starts when MAIN says the hardware is clear, and ends only when MAIN ends it**: Home, a
switch, the window's close, the kill button, quit, or the process dying. It is never a count. Windows,
peers and the Agent attach and detach in between. A reload is the same window detaching and attaching:
the cameras and the graph go on, and it leaves the mirrors as they are.

**A failed opening outside the kit is retried by going Home and opening the app again**; a reload does not
retry it. A [kit app](orchestrator-runtime.md#rig-app) offers Retry.

**A visit whose app window has no live page ends**: when that page's process is gone, or its main frame
did not load, MAIN closes the window (`lost-page.ts`), and Welcome comes back as after any close. A load
cut short by the next one, a reload among them, is no loss; nor is a debug or projection window's page.

An edit or a command may come before the opening is done. An edit holds once the app is ready. A claim
ends with its peer's connection or with the process. What was reported before the app's window attached is
sent to it when it does.

## 2. Resource scopes (`defineResourceSession`)

Sessions with hardware own their lifecycle through a **ResourceScope**:

- `scope.use(acquire, release)` — acquire a resource; releases run LAST,
  after every deferred cleanup (leases outlive the loops using them).
- `scope.defer(cleanup)` — LIFO cleanup drain, async-aware.
- `scope.cancelled` — an opening the operator left mid-acquire lets go of what it
  still gets.
- `idle()` returns a drain promise; `drained()` awaits every in-flight
  release, including ordered async teardown (stop capture → flush recording →
  release leases). This is what the teardown ([windows](../application/windows.md#quiescence))
  and V1 rest on: **"closed" means session-idle-drained, not
  window-destroyed.**

Camera access goes through the **registry** (`orchestrator/registry.ts`):
per-serial refcounted leases. A session declares the pipes it wants of a leased
camera ([graph](./stream-graph.md#description)); the registry keeps ownership inside the orchestrator process.

## 3. The store

Persisted config is orchestrator-owned (`store-hub.ts`): the renderer's
`lib/store.ts` proxies reads/writes over the channel, the orchestrator owns
the file. One writer, many mirrors — the same echo discipline as session
state. Scratch namespaces let a wizard (e.g. calibrate-extrinsic) persist
mid-flow state across a dev restart.

## 4. Diagnostics

`orchestrator/diagnostics.ts`: `report()` broadcasts errors to every window
regardless of subscription (failures with no owning session, e.g. registry
errors); `span()` records boot/step timings surfaced in the profiler. The
session-status channel seeds the current error to a window that joins an
already-failed session.
