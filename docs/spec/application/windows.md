# Windows, lifecycle & orchestrator instances — behavior spec

Behavior contracts for the multi-window shell and per-app orchestrator
lifecycle: `app/electron/main.ts`, `window-manager.ts`, `window-manifest.ts`,
`orchestrator-instances.ts`, `orchestrator-exit.ts`, and the renderer window
hosts under `app/src/windows/**`. Source files carry `// spec:` pointers here.

## Window manager state machine {#window-manager}

`window-manager.ts` — main-process window state machine, deliberately
Electron-free: every platform effect goes through injected deps (`spawn` creates
the real BrowserWindow in main.ts; `endCurrent` ends the running app's process unless it is
busy; `notifyRefusal` surfaces a
busy refusal). Unit-tested with fakes (`test/window-manager.test.ts`).

Adopted defaults:

1. **Welcome rule** — Welcome CLOSES on app open, respawns when the last app
   window closes. Only an APP window closing respawns it (closing welcome itself
   must not), and never mid-switch (the gap between "A closed" and "B spawned" is
   not "no app open") or during quit.
2. **App exclusivity + switch** — opening app B while A is open is a SWITCH: **A is asked first, and
   stays, untouched, if it is busy** (mid-capture, recording or saving). Otherwise its process ends as at
   any close, its windows close, and B spawns, which waits for A's hardware. welcome→app rides the same path.
   Switches serialize (`switching` promise) so a second openApp queues behind the one under way.
3. **Switch inheritance** — the new window lands on the same bounds +
   fullscreen/maximized state as the window it replaces (both directions). The
   app→welcome direction reads a last-known snapshot because the BrowserWindow is
   destroyed by the time the welcome rule fires.

### Focus {#focus}

Source: `app/electron/foreground.ts`

**A window opened while FoveaCam is not the active app shows without taking focus**, and a window
that is already open is not focused then either. So what the Agent or a peer opens never takes the
keyboard from another app. FoveaCam is active only on the word of macOS; elsewhere it always counts as active.

- The Dock, a recording opened from the Finder and a second launch are the operator's own acts: their windows ask for the front.
- So do a launch's first windows, unless `FOVEA_BACKGROUND=1`, which the acceptance scripts set. A launch that macOS keeps in the background is quiet from then on.
- A full-screen window is the exception: macOS moves to its space.

### Page policy {#page-policy}

Source: `app/lib/content-security.ts`, `app/electron/window-isolation.ts`

Every page runs isolated and without Node, and carries a content policy in its entry HTML:
scripts from the app's own bundle only, no inline script or handler, no `eval`, no frame, no
worker, no plugin, images from the app or inline data. Nothing may connect anywhere, except
the TeleCanvas preview to `ws://127.0.0.1`. So markup from another machine, which the preview
shows by design, is drawn and never runs.

- `file:` is served from the bundle's folder alone (`confineSession`), so `'self'` means the
  bundle and not every file on the disk; script tags, `import()` and worklets included.
- A page never leaves its entry, opens no window and embeds none (`confine`). The one external
  page, a new release, is opened by main from its own update check.
- Pages may go full screen and write to the clipboard. Every other permission is refused,
  reading the clipboard included.

| Preload | Windows | Process |
| --- | --- | --- |
| `sandboxed` | Settings, TeleCanvas, Connector, Profiler | Sandboxed; the bridge alone |
| `viewer` | Viewer | Bridge, playback port, and a [surface worker](../orchestration/frame-surface.md#isolation) without Node |
| `renderer` | Welcome, apps, projections, debuggers | Bridge, and a surface worker with Node |

### Bridge {#bridge}

Source: `app/electron/bridge.ts` (channels), `bridge-access.ts` (who may use them), `ipc.ts`

**A window can call only what its own UI needs.** `WINDOW_METHODS` lists the methods of each
window class, and a preload installs no others. `test/bridge-access.test.ts` compares each list
with the methods that the window's components name, so it can be neither short nor generous.

**Main checks the caller, not the page.** Main remembers the class of each window it creates.
Every channel is refused by name unless the message comes from the main frame of a window of a
listed class that still shows its own entry. Pushes reach the same windows only.

| Window | Beyond title bar and settings documents |
| --- | --- |
| Welcome | Open an app or Settings; the camera list and main's summary of the rig |
| App, debugger | Sessions, save runs and paths, opening its own sub-windows; apps also draw on the TeleCanvas |
| Projection, Profiler | Sessions; the profiler also its snapshot folder |
| Viewer | The playback engine, for the file main opened the window with |
| Settings | Sessions; clear, list, trash, import and export documents; the TeleCanvas display |
| TeleCanvas | Nothing but its server's status and the button to Settings; no title bar items, no documents |
| Connector | Listener, peers, commands, log, code access and its token |

Main's own documents (`connector`, `telecanvas-displays`) are closed to every window. The
Connector window is the only one that configures the listener or code access; the plug in the
other title bars shows the state and opens it.

A document write is refused unless `WRITABLE_DOCUMENTS` (`electron/store-access.ts`) lists the
document for the caller's class: `config` for apps, the viewer and Settings; triples, calibration
records and the calibration overlay for Settings alone. Clearing and trashing follow the same table.

### Session access {#session-access}

Source: `app/orchestrator/session-access.ts`, enforced by `Hub.attach` in `runtime.ts`

The bridge ends where a window's port begins, so the same rule holds behind it. Main stamps each
port with the window's class and app from its own table (`windowBySender`); nothing the page sends
is read. `SESSION_ACCESS` names, per class, the commands and state writes it may use.
What it does not name is refused with `not_permitted`, and reported once per class and command.

| Window | Commands | Writes state, opens again after a failure |
| --- | --- | --- |
| App | Its own session: all. Controller: connect, disconnect, enable. [Cameras](./camera-controls.md): read and set exposure and gain | Its own session |
| Debug | On its app's session: capture shot, preview, save, discard; decoder inspection get, save | — |
| Projection | — | — |
| Profiler | — | — |
| Settings | Controller: refresh, restore, format, reassign camera, read record | — |

All five may read the performance snapshot, and observe any session; apps, debug windows and
projections may connect pipes. A projection may connect any advertised ring pipe, not only the one it
was opened for, and only to read it. The other classes get no port. Connector and Agent calls do not
come through a port and keep their own gate. `test/session-access.test.ts` compares the table with
the commands each window's source names, so it can be neither short nor generous.

Window identity: `spawn()` is the single chokepoint. It resolves a stable
`windowId` (recovered from a restored URL, else minted `<appId|class>-<n>`,
unique among LIVE windows) and ALWAYS stamps it into `search` as `?win=` — the
packaged build loads `entry + search` (a restored `url` is only honored on the
dev origin), so `search` is the one slot carrying the id in every mode. The id
survives reload + manifest restore, and the renderer reads its own identity from
it. Composition namespaces `win/<windowId>/...` on it.

Sub-windows: a window may declare an `owner`. On owner close, the child's
class `onOwnerClose` policy decides `cascade` (close with owner — the debug
drawer, the sole cascade class) or `survive` (stay with a frozen last frame —
projection/viewer). `toggle`/`toggleDebug`/`openDebug` are the keyed
open/focus/close primitives; `kind` in the dedupe key `debug:<session>:<kind>`
lets one session own more than one debug window (debugger AND capture-preview).

Window classes and their singleton/exclusive/welcome-counting behavior live in
`@lib/windows` (`WINDOWS` table); openers: `ensureWelcome`, `openConfig`,
`openTeleCanvas` (singletons), `openProfiler` (per-instance keyed — see
[profiler binding](#profiler-binding)), `openViewer` (one per file),
`openProjection` (0..N, survives source close), `openApp` (exclusive).

## Welcome {#welcome}

Source: `app/src/windows/WelcomeWindow.vue`, `app/src/rig-view/`, `app/lib/rig-status.ts`, `app/lib/rig-cards.ts`, `app/lib/rig-needs.ts`

The app list on the right; on the left the rig's model (`app/assets/rig-model`), with a card for each
of its four parts. No hardware is opened for it.

- **Cameras** come from the probe: lit when found, a ghost when not, plain before its first list. A
  camera without a role of its own stands in the status row.
- **The controller** comes from the probe too, which lists the serial ports, opens none, and knows it
  by the USB ids an app opens it by. Plain when the listing failed or did not answer in time.
- **Calibration** comes from main (`rig:status`), which reads the stores after each post of the probe:
  Welcome reads no store for it. Per camera: the record in force, and what the controller holds
  against it.
- **Last seen.** All of the controller but its port is as the host last saw it, and each such row has
  the clock with the date: its records (host copy) and `["controller-last-seen", <serial>]` (firmware,
  which is the protocol's version too, store revision, calibration check), which the controller
  session keeps. No app has read it: a dash. Not listed: the one seen last; when the host does not
  know which of two that is, neither.
- **A gap.** With some camera connected and a part missing, the status row has the warning glyph, the
  cameras of the rig found of three, and what is missing. An app that cannot work without a missing
  part (`rig-needs.ts`) is dimmed and names it first in its tooltip; it opens as before. What is not known
  is not missing.
- **What an entry is for.** Every entry has a tooltip: its use, then its needs (`about` in `APP_REGISTRY`).
- **The model is optional and private**: `duo.glb` is ignored by git, and the build takes it into a lazy
  chunk when it is there. Without the file, without WebGL, or when the context is lost, the picture
  stands in its place.
- A found part keeps the look of its material and has a line and a glow of its role's colour around it,
  the same for all four; highlighted, both are stronger.
- A ghost is one flat outlined shape, and casts no shadow. What belongs to no part is a ghost only when
  none is found.
- The rig fills the band between the upper and the lower cards. It turns 45° either way, so that the
  lines to the cards stay apart; double click goes back.
- Pointing at a part or its card, or reaching the card with Tab, highlights both.
- The model is drawn only when something changed.

## Manifest & dev restart {#manifest}

`window-manifest.ts` — snapshot/restore of the open window set for the dev restart
flow (Ctrl/Cmd-Shift-R, dev only). `collectManifest` snapshots every open window;
`saveManifest`/`consumeManifest` persist it one-shot; `restore` re-spawns the plan
(profiler recovers its per-instance binding from the persisted URL and opens
straight into the frozen "session ended" state — the instance is gone after a
restart and must never re-attach). Dev restart relaunches the whole app so the
orchestrator boots fresh; production blocks reloads/navigation. Plain Ctrl/Cmd-R
is reserved for the recorder trigger in every mode.

## Disposable orchestrator instances {#instances}

`orchestrator-instances.ts` — the typed instance registry (Electron-free +
unit-tested); the fork/port/janitor wiring is injected from main.ts. Each app
activation forks a FRESH orchestrator `utilityProcess` that owns `core` (cameras,
vision, control, hardware I/O). Closing/switching the app disposes it: bounded
drain-and-quiesce → ack/timeout → SIGTERM (then SIGKILL) → janitor. Teardown errors die with the
process, so the Welcome launcher never wedges.

- **Hardware gate** — the registry enforces ≤ 1 hardware instance (Aravis is
  per-process exclusive). `hardwareAlive()` pauses the enumerate-only probe and
  broadcasts the live-session banner.
- **Clean-vs-crash** — decided by the `quiesced` ack, NEVER the exit code. A clean
  exit acks after an acknowledged MEMS disable + camera release; any exit without that
  ack is a crash → the janitor runs.
- **Reap** — `teardown` sends `shutdown` and arms the reap at `QUIESCE_MS` (6 s, above
  the child's worst-case drain of about 4.75 s). Every reap (deadline or ack) sends
  SIGTERM, then SIGKILL after a 1 s grace if the process is still there. A
  `{ type: "finalizing" }` message from a draining, un-acked instance re-arms the reap
  once at 32 s (the recorder allows 30 s) and extends the release deadline.
- **Switch** — `endCurrent` sends `{ type: "shutdown", unlessBusy: true }`. A busy session answers
  `busy` with its reason before anything is touched, and only that keeps the current app. Otherwise the
  [teardown](#quiescence) begins, which is the answer; one that does not answer within 10 s is torn down
  too. One already ending is not asked, though it still finishes a recording: the new app opens and
  waits for it.
  An open that arrives while the app's window is closing waits until it is gone, then opens anew. **A page that hangs
  while closing blocks every later open**, each for 3 s; then the open fails and says so.
- **Down reports** reach the instance's owned and attached windows and every unbound
  (projection/debug) window whose channel was brokered to it.
- **Lost page** — an app window whose page crashes or fails to load closes, and Welcome comes back
  ([the visit](../orchestration/sessions.md#visit)).
- **Reopen** — CrashReport's "Reopen app" calls `foveaBridge.restartApp()`. Main
  resolves the sender to its app window (also from an owned debug window), requires the
  bound instance to be dead, and replaces the window and instance in place; the new
  instance waits on the hardware-clear gate. A rejected restart leaves the button in a
  failed state with the error in its title.
- **Closed registry** — once quitting, `WindowManager.spawn` and
  `OrchestratorInstances.open` refuse, so a `recording:finished` during quit opens
  nothing.
- **Brokering** — main brokers a direct `MessagePort` between each
  renderer and its instance; frames/commands then flow point-to-point. A window
  BOUND to an instance (an app window that owns it, or an attached profiler) routes
  to THAT instance only; if its instance is dead, fail CLOSED (replay the typed down
  report, broker no port — a profiler must never connect to another session). An
  UNBOUND window (projection/debug) routes to the CURRENT live instance.

### Opening an app {#open}

Source: `app/electron/open-app.ts`

**`open(app, by)` answers the instance the app runs in and a promise of how its opening ends, or a refusal
by name. It never throws.** The operator is also shown a refusal in a dialog; the Agent is only answered.
An app that is open is focused ([when FoveaCam is active](#focus)) and answered as it stands.

| Refusal | Meaning |
| --- | --- |
| `busy` | The app that runs is recording, capturing or saving, and stays |
| `not_closed` | The window before did not close within 3 s |
| `ended` | The app's window is there but its process has ended: its Reopen button starts a new one |
| `ending` | FoveaCam is closing |
| `unknown_app` | There is no such app |
| `failed` | Anything else, with its message |

The opening ends `ready`, or not with the error the app shows. The instance tells MAIN of each opening
(`{ type: "opening" }`), a retried one too. It can take up to about 50 s while the previous app ends;
`launch` waits 8 s of it and then answers `ready: false`, "It is still opening."

## Profiler per-instance binding {#profiler-binding}

A profiler pins to ONE instance. It is registered as an observer ATTACHMENT, never
an owned window — closing it can't dispose the instance, and the instance's death
can't close it (it freezes with its accumulated data, "session ended/crashed"). The
binding rides the URL (`instance` + `session` params) so it survives reload/restore
and the connect broker routes fail-closed to it. Keyed by `instanceId`: re-clicking
the chart icon for the SAME live instance re-focuses its profiler; a NEW app opens a
SECOND profiler. Opened from the status-only Welcome (no live instance) it is
unbound → "no active session".

## Hardware quiescence & crash safety {#quiescence}

Safety invariant: MEMS mirrors + cameras must NEVER stay armed past orchestrator
death, even on crash. Three nested nets:

1. **Quiesced handshake** — on `shutdown` the instance disarms the MEMS first
   (`quiesceController`: latch every enable off, disable, release the device even when
   the disable fails), then idles every camera-owning session with
   `releaseResources()` and waits up to 1.5 s for their drains, then `closeRegistry()`
   (bounded at 1 s; refuses later opens, closes the open cameras before awaiting a
   pending discovery pass). An instance never granted hardware-clear has no cameras to
   release. It posts `quiesced` only when the disable was acknowledged and the camera
   release completed. Once the disarm is acknowledged and a session is still
   finalizing a recording, it posts `{ type: "finalizing" }` and drains for up to
   30 s. Every exit without the ack (a failed disarm or release, an uncaught
   exception, a cold SIGTERM) ends in a self-SIGKILL: `process.exit` can hang on a
   wedged writer and main's reap deadline covers only an instance it is tearing
   down. Nothing that throws during a teardown can prevent that exit. Main's janitor
   then sweeps the mirrors and cameras. Every session is released before any drain is
   awaited, so the order of the sessions cannot matter.
2. **Janitor** — a one-shot cleanup `utilityProcess` (`orchestrator/janitor.ts`)
   forked by main on ANY non-clean instance death: fresh process, fresh device claims.
   It disables every serial port matching the default controller ids plus every port
   an instance recorded with `{ type: "controller:port", path }` (posted on connect;
   `path: null` only after an acknowledged disable). It sends Enable=false even on a
   version mismatch or a failed version check, bounds each attempt at about 1 s,
   retries 3 times per port, handles ports in parallel and stops every camera's
   acquisition once the MEMS step settles or after 2 s (the stops are synchronous
   native calls and must not starve the disable exchange), also clearing
   TLParamsLocked. It exits 1 on any failure or
   on its 8 s deadline, after telling main which device did not confirm and why. Main treats
   only exit 0 within 10 s as success; a failure raises the
   [not-disarmed notice](#not-disarmed) and keeps the instance unreleased. The
   hardware-clear gate still opens for the next instance.
3. **Detached watchdog** — a sibling process (`janitor.js` in `watchdog` mode,
   `ELECTRON_RUN_AS_NODE` so it outlives main and can load `core`) that polls a
   per-main-pid state file and main's liveness. Main writes the file atomically
   (`<file>.tmp` + rename) with the live pids, the recorded serial ports and
   `watchdogPid`. Only an absent file stands the watchdog down; an unreadable read
   keeps it polling with the last readable state. If main dies with the file present,
   the watchdog waits for the orphaned orchestrator to be reaped, runs the same
   quiescence and exits. A failed quiescence writes `hardware-unreleased.json` in the
   data directory, a confirmed one removes it. The
   watchdog ignores SIGTERM, SIGINT and SIGHUP, which a dev restart sends to every
   child of main, detached or not. The startup sweep removes a stale file only when both its
   main pid and its watchdog pid are dead.

Quit path (`app/electron/shutdown.ts`, shared by quit and dev restart):

1. Confirm running viewer exports (Cancel leaves the app untouched).
2. Mark quitting and close the instance registry.
3. Close windows (bounded at 3 s).
4. Release hardware and stop services together: `registry.releaseAll()` tears every
   instance down and resolves true once all are released (acked, or janitor
   succeeded), false at once when a janitor failed and after the release deadline
   otherwise. The connector, Agent, viewer engines, probe and TeleCanvas stop alongside,
   bounded at 3 s.
5. Stand the watchdog down only when every instance was released; otherwise leave
   `hardware-unreleased.json` and a system notification, and exit at once with the state
   file in place, so the watchdog quiesces.

Below the three nets, the controller disarms itself when no acknowledged request
arrives for 3 s ([lease](../controller/serial-protocol.md#lease-and-disarm)). The device keeps the
lease alive from the orchestrator's JS loop, so an orchestrator whose loop hangs loses
the mirrors within that time even while its window stays open. The hang itself is not
reported, and its cameras stay open until the window closes; then the reap and the
janitor apply.

### Not disarmed {#not-disarmed}

Sources: `app/electron/hardware-alarm.ts`, `app/lib/hardware-alarm.ts`,
`app/src/components/HardwareNotice.vue`

A disarm that could not be confirmed never blocks anything. The notice stands in every
title bar ("Not disarmed", fault glyph; the tooltip has the reason, the tries and the
controller's lease) and once per reason in the error tray, from the first failed sweep
until one confirms, across launches (`hardware-unreleased.json`).

- Main sweeps again every 10 s while no app instance runs. An app opened during a sweep
  waits for it to end, not for its result.
- An app's own acknowledged disable of the controller ends the notice, unless a camera is
  still owed.
- Sweeps are more than three leases apart: the requests of a sweep are acknowledged
  requests and renew the controller's lease, so closer ones could keep a controller armed
  that executes them late.

What holds when the link to the controller is unhealthy:

| Link | Guaranteed | Not guaranteed |
| --- | --- | --- |
| Requests do not arrive | The controller disarms itself 3 s after the last request it acknowledged | That the host learns of it |
| Requests are executed late | The disable is executed once enough later requests push it through, or the lease lapses first. An ENABLE still waiting in the link can arm the drivers again, for at most 3 s after the last request executed | Any time bound while an app still sends requests |
| Answers are lost | As above; the state is only unknown to the host | A confirmation |
| The controller's program hangs | Its hardware watchdog resets it, and it starts disarmed | A confirmation |

The host can only report a disarm it was told of. Without an answer the 3 s lease is what
switches the mirrors off.

### Teardown log and exit history {#exit-history}

Sources: `app/orchestrator/teardown.ts` (steps, in the instance),
`app/electron/instance-exits.ts` (history, in MAIN).

The instance logs one line per teardown step (`mirrors`, `sessions`, `cameras`) with its
outcome and duration, naming the sessions a timed-out drain still waited for, then one
line for the end: acked, not acked with the steps responsible, or a cold exit, which
never acks by design. The stretches around them have names too: `request` (from MAIN's
`shutdown` to the start), `reap` (from the ack to MAIN's SIGTERM) and `exit` (from
there to the end of the process). The same events go to MAIN, which logs one line for every exit and
adds it to `crash-logs/instance-exits.json` in the data directory: counts since the file
began, the last 50 exits, and whether the janitor confirmed each un-acked one. MAIN starts
the janitor before it writes. A file that cannot be read is renamed to
`instance-exits.json.unreadable-<ms>`, and the new count names it. A step whose outcome was
reported decides the name before a missing report does.

| Outcome | Meaning |
| --- | --- |
| `acked` | Mirrors disarmed and cameras closed. A session drain that timed out does not prevent this |
| `mirrors-not-disarmed` | The controller did not acknowledge the disable, whatever ended the instance |
| `cameras-not-released` | A camera did not close in time |
| `reap-deadline` | MAIN's deadline ended a teardown that was still running |
| `cold-exit` | The instance ended itself after an uncaught error or a SIGTERM |
| `died-in-teardown` | The process ended during a step |
| `died` | The process ended with no teardown |

Read it in the profiler's Log tab, or with `return api.instanceExits()` through
[`/agent/v1/execute/main`](../orchestration/agent-api.md).

## Crash diagnostics {#crash-diagnostics}

`orchestrator-exit.ts` + `crash-report.ts` + `log-ring.ts`. The orchestrator (and
ONLY the orchestrator) is forked with PIPED stdio; every chunk is tee'd faithfully
to the parent terminal while a per-instance `LogRing` keeps a bounded tail (~256
lines / 64 KiB). Electron's `crashReporter` writes LOCAL-only minidumps (never
uploaded) to a stable dir under userData. On a non-clean exit, `enrichDownReport`
flushes the ring to a file, inlines a tail, and pairs the newest minidump whose
mtime is at/after the instance's fork time (best-effort attribution — multiple
instances share the dir). The enriched report is remembered per instance so a
late-attaching profiler replays the same frozen banner, and pushed to the dying
instance's OWNED + ATTACHED windows only (scoping) — a new instance's app
window must never react to the old instance's death.

## Config store authority {#config-store}

MAIN is the single config-store authority. `StoreMain` owns the cache + fs +
broadcast; renderer windows talk to it over `store:*` IPC, orchestrator instances +
the probe over their parentPort. A per-instance store-hub could not see across
instances. Settings / TeleCanvas windows are singleton, UNBOUND, orchestrator-free
— their store goes straight to MAIN, so a config edit applies live across every
window with no instance to back it. Main itself sets `FOVEA_DATA_PATH` for its own
process (not just children) so its reused fs primitives resolve the store root.

An unpackaged dev run started with `FOVEA_DATA_PATH` set keeps its whole profile there,
`userData` included: a test of the real app never touches the owner's settings. A packaged
app ignores the variable. MAIN overwrites it with the directory in use, so MAIN and every
child (instances, probe, janitor, watchdog) read one path.

The single-instance lock belongs to a profile, so a redirected run can start beside the
owner's app. It therefore gets no rig: no camera is listed or opened, no controller is
connected, and its janitor and watchdog disarm nothing. `FOVEA_DATA_PATH_RIG=1` gives it
the rig, for a machine where no other app runs.

## Update check {#update-check}

Sources: `app/lib/update-check.ts` (rules), `app/electron/update-check.ts` (MAIN),
`app/src/components/UpdateItem.vue` (titlebar).

The packaged app asks GitHub for the latest release 15 s after start and then every
24 h. A dev run never asks. A launch with `--agent-api` asks only when
`["config"].update_check` is stored as `true`; otherwise unset means on. Turning the
setting off stops the timer and drops an answer still on its way; the menu's
**Check for Updates…** works either way.

What leaves the machine is one unauthenticated request, with no body, token, cookie,
machine or user identifier:

| Part | Value |
| --- | --- |
| Request | `GET https://api.github.com/repos/uf-focus-lab/FoveaCamApp/releases/latest`; a prerelease build reads `/releases?per_page=20` |
| `User-Agent` | `FoveaCam-Duo/<app version>` |
| `Accept` | `application/vnd.github+json` |
| `If-None-Match` | the ETag of this run's previous answer, if any |

The runtime adds only generic fetch headers (`accept-encoding`, `accept-language: *`,
`sec-fetch-mode`). GitHub sees the IP address, as with any request.

- Versions compare by semver precedence. A full release ignores prereleases; a
  prerelease build is offered newer prereleases and full releases.
- Offline, a 10 s timeout, a rate limit (403/429) or a malformed answer is
  *unreachable*: silent for the daily check, a message for the menu's, and an update
  found earlier stays shown. A 404 means nothing is released yet, so the app is current.
- The page opens in the system browser only if it is under
  `https://github.com/uf-focus-lab/FoveaCamApp/releases/`. Nothing is downloaded or
  installed: the bundles are unsigned, so the user replaces the app.

## Push safety {#push-safety}

A push to a dying window is correct to DROP, never fatal: `orchestrator:down` can
throw "Render frame was disposed before WebFrameMain could be accessed" while the
parent restarts. `pushTo` guards `isDestroyed()` AND wraps `send` — the render
frame can be disposed between the check and the send (webFrameMain race that
`isDestroyed()` won't catch). Log at debug; never throw.

## File association {#file-association}

`.fcap` (current) + `.fovea` (read-only legacy) open one viewer window per file.
macOS delivers via `open-file` (can fire BEFORE `whenReady` when the app is
launched by the file — pre-ready paths queue until the window manager can spawn);
Windows/Linux via argv → the `second-instance` handler (single-instance lock).
