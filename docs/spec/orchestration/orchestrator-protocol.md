# Orchestrator client protocol — behavior spec

Behavioral contracts for the renderer↔orchestrator client library (`app/lib/orchestrator/*`).
Renderer-safe, Vue-free, core-free (type-only imports). Source pointers are per section;
the code carries only load-bearing invariants inline.

## Graph topology contract {#graph-contract}

Source: `app/lib/orchestrator/graph-contract.ts` (types only, zero runtime)

The orchestrator's stream node graph: every producing endpoint (camera source, converter,
undistort, KCF, detector, fovea crop, vision kernels) and every consuming endpoint
(renderer views, worker inputs, recorder) is a NODE with a unique path-like id (= its
output stream id); connections are EDGES carrying the stream's type + measured flow. Stats
fold from the existing meters (native ThreadMeter probes, pipe meters, JS
WorkloadSnapshot) — same numbers the profiler tables already show, keyed onto the graph.

### Id scheme

`/`-separated paths, two roots:
- `camera/<serial>[/...]` — shared resource bricks, broker-owned, refcounted (e.g.
  `camera/123`, `camera/123/convert`, `camera/123/undistort`, `camera/123/kcf`,
  `camera/123/undistort/fovea/2`).
- `win/<windowId>/[...]` — window-composed nodes (renderer-demanded, lifetime = the
  composition; e.g. `win/tracking-1/display`).

A format access modifier stays in the last segment as `@<PixelFormat>` only when a SECOND
simultaneous format of the same stream exists; the default format is unsuffixed and lives
in the type. `ContainerDtype` = the sensor schema's decoded dtypes plus "F32" for DERIVED
float pipes (the stereo brick's disparity map — not a sensor format: no PIXEL_FORMATS row,
no renderer decode path).

## SHM transfer pool (shm-client) {#shm-client}

Source: `app/lib/orchestrator/shm-client.ts`

For pages that need the pixels themselves (views draw through the
[frame surface](./frame-surface.md) and do not use this). The renderer gets an `shm`
descriptor, not pixels: the actual read runs in the window's surface worker (which alone
can load the native reader addon), and the bytes come back over a dedicated `MessagePort` as a TRANSFERRED
`ArrayBuffer`. This module owns that port handshake, the ping-pong buffer pool that
recycles transferred buffers (so a steady stream doesn't churn allocations), the per-read
timeout, and the message protocol with the worker. `client.ts` just calls `read()` in its
frame flush and `release()` when a materialized frame is replaced/dropped.

### Buffer-ownership invariants (mirrored by shm-client.test.ts)

MessagePort transfer moves ownership away and back — this is the whole ballgame:
- success → buffer becomes `payload.data`; caller returns it via `release()` once the frame
  is displaced.
- null → no new frame this read; buffer is reclaimed to the pool here.
- error → buffer reclaimed to the pool here; read rejects (→ null).
- timeout → read rejects; the buffer is still in the worker's hands, so it is reclaimed by
  the STALE-response path when the late read-done arrives with no matching pending entry.
- stale → read-done with no pending entry (already timed out / disposed) → buffer reclaimed
  to the pool.

## Pipe contract {#pipe-contract}

Source: `app/lib/orchestrator/pipe-contract.ts`

The orchestrator ADVERTISES typed SHM pipes; a renderer selects one by id, `connectPipe`s
ONCE to get a `PipeHandle`, then reads pixels per-frame straight from the shared segment via
the reader addon (`reader.readInto(handle, dest, lastSeq)`, dest reused). Nothing rides the
Channel per-frame (`frames: []`, no per-frame descriptor). The publisher (a C++ thread,
`core.Pipe`) owns the segment. `PipeSpec` IS the explicit frame typing: `bytesPerFrame` /
`dtype` / `pixelFormat` are declared up front, so raw/16-bit/packed pipes are sized and
decoded correctly instead of inferred from shape; `pixelFormat` / `dtype` are the canonical
values from the single schema, imported read-only. Vue-free.

## Orchestrator client {#client}

Source: `app/lib/orchestrator/client.ts`

Renderer-side orchestrator client: wraps the RPC `Channel` in Vue's reactive shape so
modules read/write authoritative orchestrator state as if it were local. `state` → reactive
mutable object (property set = command; value tracks the server echo); `telemetry` →
reactive readonly (subscription-driven); `frame(name)` → readonly Ref (dynamic keys,
latest-wins, coalesced to one rAF); `call(name, arg)` → Promise of the command result. All
authoritative state lives in the orchestrator; the renderer holds only echoes, so multiple
windows stay consistent for free. `state`/`telemetry` keys are enumerated once from the
contract's default POJOs at `useSession()` time, so every key is live immediately.

An echo never overwrites a newer local edit. Each state write carries an `edit` number that
grows with every edit in the window; the session stamps every state value it sends a window
with the newest `edit` it had seen for that key, and the client drops a value stamped older
than its own last edit. A correction of the last edit carries that edit's number and shows.

## State patches {#patch}

Source: `app/lib/orchestrator/state-patch.ts`, `ServerSession.accept`

**A patch names single values, and a peer's patch is dropped whole, and named, if one of its paths
was set after the revision it was based on.** `session.patch({ "gains.kp": 0.2 })` in a window, the
Agent's [state route](agent-api.md#routes), a peer's `patch` command and a rig app's `settings` all
go through `accept`. A peer's or the Agent's patch without a revision, a whole number, is `invalid`.

1. A path ends at a value without fields of its own: a number, a text, a list, null. Two callers on
   different fields of one object both keep theirs.
2. The operator's patch is never `stale`; all windows are one operator, and the last write wins.
3. A peer is `stale` only by its own paths. State a session writes itself, such as a loop's result,
   raises the revision and makes nobody stale; state set within a window's write, a patch or a
   command counts as set by its caller. Every answer carries the revision (`rev`) the peer
   bases its next patch on; a second patch from the older one is stale too, by the peer's own first.
4. The contract's `normalise(next, previous)` makes the whole state admissible, without hardware.
   The answer's `set` holds what is in force: the paths asked for and those changed with them.
5. Then the session's watchers run; what they set themselves is told after the patch. If one throws,
   the patched state goes back, no window hears of the patch, and the answer is `refused`. **This is the
   one place a watcher runs twice**: those that had already run, never the one that threw nor those
   after it, run once more with the old values. One that throws on those is reported, not run again.
   While they undo, `steerable` and `follow` count as no command, so a rollback ends no halt.

| Answer | |
|---|---|
| `{ rev, set }` | In force. Windows have been told before |
| `invalid` | A path that names no single value of the state, or a value not of its type (NaN too) |
| `stale` | Names the path, who set it and when |
| `refused` | A watcher's reason, or who [claimed](#claims) the path |

A control on patched values uses `usePatched` ([continuous input](../application/shared-ui.md#continuous-input)).

Named limits:

- A command's caller is known up to its first await: what it sets later makes nobody stale.
- A rollback puts back the patched state only. What a watcher set by itself with `setState` stays, and
  windows are told of it. What the watcher that threw had done before it threw stays too, as does a halt
  ended by a watcher that ran. What a watcher leaves to run later never answers `refused`.
- Running twice shows where a watcher is no plain setting: Split Tracking's `tile` and Disparity Scope's
  `kernel` and `tracker_enabled` arm the trackers again, MirrorLink's `scan_amp` counts as set by hand,
  Calibrate Intrinsic's `method`, `pattern_size` and `dictionary` clear the samples.
- A patch taken while a rig app opens is answered before the visit's `watch` ran.
- A whole-field write (`state.key = value`) is still taken, from windows only: it is normalised and
  numbered as the operator's, but has no answer, and a watcher that throws is only reported.
  Still on it: Disparity Scope, Manual Control, MirrorLink, Single Capture, Calibrate Drift,
  Extrinsic and Intrinsic, and the controller panel.

## Claims {#claims}

Source: `app/orchestrator/claims.ts`, `app/src/components/ClaimBadge.vue`

**A peer or the Agent that claims state paths is the only one who can set them, until it lets go or the
operator takes them over.** A contract names the state that can be claimed (`claimable`): Split
Tracking `tile` and `gains`, Disparity Scope `tuning`. Its session then offers peers two commands
beside its own:

| Command | |
|---|---|
| `patch { set, base }` | A [state patch](#patch); `base` is the revision it is based on |
| `claim { paths }` | Holds the paths **while the call runs**; several run at a time, with no time limit |

1. A claim takes all its paths, 64 at most, or none, and only single values. It is `refused` when somebody, the
   caller's own other claim included, holds one of them. The operator cannot claim.
2. The first `progress` is `{ rev, set }`: the paths are held, and these values are in force.
3. Whoever else would change a claimed path is `refused`, "gains.kp is controlled by strip-1": the
   operator, other peers, the Agent, a reset such as `resetTuning`. The check comes after `normalise`,
   so it also covers a value that changes with the one asked for. Nothing of the patch stays.
4. A window's whole-field write that changes a claimed path is reported, and the window is sent
   the value in force.
5. The operator takes over by path, from an app window. The holder gets `progress { lost, by }` and
   keeps its other paths; with none left the call is `done { reason: "taken over" }`. The paths
   count as set by the operator then, so a patch of the holder still under way is `stale`. A peer may
   claim them again; the operator takes over again.
6. Cancelling the call, the holder's leaving and the session's closing free every path. Over HTTP the
   claim lasts as long as its request, whose connection is probed after 10 s of silence; `wait=ack`
   is refused, and `claims` in the session's snapshot shows that it holds. A failed opening of the
   app and its retry keep the claim.

Windows see the holders in the session's status (`claims`: path to name). `ClaimBadge` goes around
each control of a claimable path: while claimed the control is disabled and still shows the live
value, and a badge names the holder: on a slider before the value, on a field above its corner.
Hovered or focused, the badge grows into **Take over**. The freed control ignores the pointer for
300 ms, so a double click changes nothing, and gets the focus when the keyboard took over. A reset
is disabled while one of its values is claimed.

Named limits:

- Commands cannot be claimed, and state a command sets for itself is not checked. No state a
  session's own loop or commands write may be `claimable`.
- A peer is known by its name; the operator and the Agent are known by their kind, which the hub
  sets, and their names are reserved. The Agent has no identity between calls: all HTTP clients
  share its claims and the 8 open calls of one caller.

## Spin-up progress model {#progress}

Source: `app/lib/orchestrator/progress.ts`

A session declares an UPFRONT list of steps at the start of its activation and transitions
each one (pending → active → done) as it works; the list rides the per-session STATUS
channel (`SessionStatus.progress`) so every subscribed window renders a progress overlay
generically — no typed contract per app. Renderer-safe and Vue-free on purpose, and a LEAF
(no import of runtime.ts / protocol.ts) so `SessionStatus` in protocol.ts can reference
`ProgressItem` without an import cycle.

A failing activation leaves the list frozen and reports through `fail()`. While the session
has an error, the overlay draws the frozen active step as failed (the error as its tooltip)
and the steps after it as skipped, and the error banner stays above the overlay.

A [rig app](./orchestrator-runtime.md#rig-app) whose opening failed, or that found no cameras, sets
`SessionStatus.reopen`; the other apps do not offer it.
The banner then shows a retry button, which sends `topic.reopen`: the session goes idle and opens
again in the same process, and the windows keep their subscriptions. It is ignored unless `reopen` is
set, and it is cleared as soon as that starts. A process that died is the crash bar's.

## PID-override contract fragment {#pid-override-contract}

Source: `app/lib/orchestrator/pid-override-contract.ts`

The single, module-agnostic definition of the state field + command that expose a control law's
override slot across the orchestrator↔renderer boundary (a pointer drag pins the output while
the control law is held reset) — the role a per-module `contract.ts` plays, factored out so
ANY module gets the identical shape. Strictly Vue-free (imports only
`@lib/orchestrator/protocol`): module contracts are imported by the orchestrator bundle too,
so pulling Vue here would break the Vue-free-orchestrator rule. The renderer proxy that
consumes it (`usePidOverride`) lives in the client lib; the orchestrator mapping
(`applyPidOverride`) lives in `@orchestrator/pid-override`.

## RPC channel {#protocol}

Source: `app/lib/orchestrator/protocol.ts`

Transport-agnostic RPC duplex shared by the orchestrator process and the renderer client. It
knows nothing about Electron or Vue — it speaks over an `Endpoint` (a minimal
postMessage/onmessage pair), so the same `Channel` runs on a DOM `MessagePort` (renderer) and
an Electron `MessagePortMain` (orchestrator). Three message shapes ride one channel:
request/response (commands, queries — correlated by id), event (state + telemetry —
fire-and-forget, by topic), and frame (display payloads — by topic, carries a buffer).

## Camera-probe contract {#probe-contract}

Source: `app/lib/orchestrator/probe.ts`

The camera-enumeration probe contract + pure helpers. The probe process, main, and the
Welcome renderer all share these types + the pure list-diff / status derivation so there is
one source of truth, unit-testable without Electron or a camera. Renderer-safe and Vue-free.
(The probe process itself is `orchestrator/probe.ts` — see
docs/spec/orchestration/orchestrator-runtime.md#probe.)
