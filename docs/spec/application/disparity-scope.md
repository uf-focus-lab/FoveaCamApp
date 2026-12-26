# Disparity-scope — developer behavior spec

Developer-facing behavior spec for the `disparity-scope` app session (auto-vergence).
Distinct from the user manual; this captures the state machine, gating semantics,
drag behavior, and precedence rules the code points here for. Code carries only
tight one-line pointers to these anchors.

The session declares the graph, writes parameters and shows results. It never stands between
a frame and a mirror ([control paths](../orchestration/stream-graph.md#control-paths)).

## Pipeline topology {#topology}

On activate: `acquireTriple` (calibration), then apply the graph of `graph.ts`: THREE
undistort nodes and a split pipeline of GENERAL-PURPOSE nodes.

- **Undistort pipes.** C = INTRINSIC undistort. L/R = HOMOGRAPHY undistort, each
  linked to its eye's mirror pose by the lease (`linkPose`; see
  [pose link](../orchestration/pipes.md#pose-link)).
- **Slice nodes** on the C undistort (the fovea crop brick, reused), steered by
  `steerCrops` as the operator moves the target or the zoom, and by the tracker's results in the
  node itself while one is followed ([slice pipe](../orchestration/pipes.md#slice-pipe)): `slice/scope-strip` (target-centered match strip)
  and `slice/scope-tile` (display center tile).
- **Scale nodes** (the match kernel does NO resizing), retuned by
  `retuneScalers` on zoom/magnification/tuning change: the strip's `scale/match`
  (ratio = match scale `s`) and one `scale/scope-needle` per fovea (`dsize` =
  `foveaTileSize`).
- **`template-match` nodes** (`match/L`, `match/R`): each reads its pre-sized needle +
  the shared pre-sized strip. Results carry the strip frame's crop ORIGIN, so
  `origin + rectCenter/s` is an ABSOLUTE undistorted-wide position — no target or drag
  flag ever rides a node.
- **`vergence` node** (`win/disparity-scope/vergence`): pairs the two matches, takes the
  tracker's object, and steers both eyes. **`mirror-out` nodes** (`mirror/L`, `mirror/R`)
  hand each eye's part to its planner track. See [match join](#match-join) and
  [actuation](#actuation).
- **Views.** Sliced/guide views ARE the slice pipes. The difference and anaglyph center
  views are [display stages](../orchestration/frame-surface.md#stages) over the two fovea
  undistort pipes, and the SGBM view colors the disparity map; the SGBM brick is PARKED
  until that view connects its pipe. Only the per-side match heatmaps remain session frame
  channels, as 8-bit maps the window colors.

### Needle geometry — the too-small-needle defect {#needle-geometry}

The needle scaler's SOURCE is the RAW fovea CONVERT pipe, NOT the L/R homography-
undistort pipe. The homography warp lands the fovea view at WIDE pixel density (a
demagnified patch) — it has already divided by the magnification once. Feeding that to
the needle scaler (whose `foveaTileSize` dsize divides by magnification AGAIN)
demagnifies TWICE (~9× linear / 81× area too small vs the strip). The raw convert pipe
is the full fovea FOV at fovea-native resolution, so `foveaTileSize` is the SINGLE,
correct ÷magnification (matching `getFoveaTile` semantics). The warped pipes stay the
stereo source (`warpedSources`) — that brick WANTS the wide-aligned warp.

Base-dims/zoom pairing (`needleGeometry`): a MEASURED magnification is a
fovea-px-per-center-px ratio → divide the FOVEA source dims; a NOMINAL zoom (window
knob or per-triple `zoom_override`, both rig-nominal FOV ratios) → divide the CENTER
dims (`W_c/z`). Pairing either zoom with the other width injects an uncorrected
foveaRes/centerRes factor. The FOVEA branch is taken ONLY when the measured tier
actually WINS the resolution order (decided by tier, not numeric identity).

## Match magnification — resolution order {#magnification}

The resolution order (`matchMagnification`):

    app-window zoom knob (state.zoom > 0)      — AUTHORITATIVE
      > per-triple zoom_override (> 0)          — the rig's stored optical zoom
        > calibration-MEASURED fovea↔wide ratio — extrinsic marker-quad ratio
          > 1                                    — degenerate but honest

`zoom === 0` is "Auto". Each tier must be finite and > 0 to be accepted; a degenerate
value falls through. The knob wins over everything when set, so a live override on the
window is never blocked by a stored triple value. This drives BOTH the tile/strip match
scale AND (via `Math.max(1, matchZoom())`) the sliced-view crop + tracker search sizing.

## Drag = parallel follow {#drag}

Pointer drag → the TRACKER's override (see [Chained tracker](#tracker)). Down/move call
`tk.override(p)`; the session switches to DIRECT FOLLOW:

- Pointer-down RESETS pan/verge/v_shift, so BOTH eyes ride exactly ON the raw cursor
  ray — parallel, vergence at INFINITY, no residual corrections — with the loop not stepping
  and NO match-score gate (the match-gated loop could never
  follow a drag onto unmatched content: the strip recenters on the dragged target, the
  foveas' actual gaze leaves the strip, both scores drop below `minScore`, control
  holds, the foveas never move).
- **The release puts Verge back to the operator's last**, if there is one since a reset, so the loop
  starts at the depth meant and not at the place nearest to infinity.
- The pointer handler writes the cursor point to the `vergence` node, which sends both eyes
  there at once, so the drag doesn't lag a match tick, and
  refreshes the freeze window NOW (`dragging` reaches the join one
  match tick late — a drag started while frozen must servo immediately).
- The all-zero controller state equals the follow command, so on release the tracker
  RE-ARMS at the drag end and the law goes on from that pose, then re-converges
  every DOF from scratch.
- A drag is `hold` and `follow: 0` on the node. So is the generic `pidOverride` command,
  except that a tracked object is still followed.

## Freeze / convergence window {#freeze-window}

`frozen()`: while the auto-follow gate is armed (including the armed-but-hunting window
before the first lock and the hybrid's re-detect recovery) OR found results flow, the
convergence timeout does NOT apply. The timeout exists for
unattended pointer-set targets, not an active tracker. Otherwise `now() - windowStart >
timeout` (timeout 0 = never, the slider-MAX sentinel). `windowStart` moves on with every step
whose error is at least 5 % less than the least since the last write, so the timeout ends a loop
that stopped getting nearer, never one that converges; a locked one becomes `held`.

**Auto-vergence DISABLED** (disabled/held freeze the CORRECTIONS, never the tracker;
`autoVergenceDisabled()`):
`timeout = -1` (the slider-MIN sentinel, label "disabled") stops the control law from
stepping — status "auto off" — but a live tracker KEEPS its target, and while
`trackerActive` the foveas keep FOLLOWING it through the frozen/manual DOF values (no
match-score gate, mirroring the drag behavior).
Pointer drags and the manual DOF sliders still steer (manual control, not auto).

The same predicate carries the MANUAL HOLD latch, status "held": a `setPid` slider
write OR `pauseVergence(true)` (the drawer's pause button — the slider-write takeover
without a value change) calls `latchManualHold()` — `windowStart = -Infinity` (covers
timeout 0, which a plain expiry can't) and NOTHING else: the tracker stays armed and
following. The latch therefore survives tracker activity — tracking and losing the object
refresh the window ONLY when it is not `-Infinity` — and is cleared explicitly by: a
pointer drag (its ticks restart the window), the `tracker_enabled` off→on
toggle (the watch sets `windowStart = now()` before re-arming), `pauseVergence(false)` (resume — cancels a live tune first, takeover
semantics), or a `pidOverride` release. `vergence_paused` telemetry publishes the
latch on TRANSITIONS (direct latch paths + the volt-telemetry tick as catch-all;
latch-state var resets at idle) and drives the pause/play toggle; the held/auto-off
status carries a " · following" suffix while `trackerActive` (parked and
actively-following are visibly different states). `disengageAutoVergence` (tracker OFF for
real, honest toggle) is the AUTOTUNE-ONLY entry: tune experiments script the target, so
a live tracker would fight them. `reset_vergence` steers the all-zero DOF state at once
(otherwise, under a hold, the zeroed readout would desync from the held mirrors). `windowStart` is refreshed on drag/track activity and
reset per activation (reset on activate is required: if the clocks initialize only at
session CREATION, a window re-entering long after boot is already past the timeout —
frozen before the first projection).

## Chained tracker {#tracker}

A `hybrid` node (NCC match+re-detect, the drop-in KCF successor) or a GRAY `kcf` node
runs on its OWN native thread, reading the C undistort node in process
(latest-wins), so tracking latency no longer rides the disparity-matching budget.

- **Following** is the node's `follow`, the number of the arm: 0 takes nothing from the
  tracker, and a new number starts anew. A tracker has no disarm; its results are
  read and not used. Overridden results (a drag pins the tracker) never steer.
- **Lost**: ten misses in a row end the run in the node. The eyes stay on the last target and
  an object that comes back is not taken up before the next arm. The session then disarms,
  restarts the convergence window and sets `tracker_lost`. A tracker that brings nothing for
  150 ms counts as lost too; the session notices that on its telemetry tick.
- **Hot-swap**: a tracker being read cannot be replaced, so the session applies its graph
  without the tracker, then with the other kind on the same node id. The new tracker is
  re-armed if the old one was armed.
- **No tracker**: a tracker that does not start is reported, and the session goes on with
  the one that ran before; when that one does not start either, or on opening, without any:
  `tracker_fault` names why, and the target follows the pointer only. Split Tracking does
  the same, and its mirrors then take the pads only.
- **Deferred swap during drag**: a `tracker_type` change requested WHILE a drag is in
  flight is DEFERRED to drag end (safe: never re-plumb the tracker mid-gesture;
  pointer-up applies the pending swap and re-arms at the settled pose).

## Match join {#match-join}

Source: `core/include/Vergence.h`. A match arrives with its crop's origin and its frame's stamp;
the node lifts it to a point of the undistorted wide picture.

- **One step per pair.** The match that completes a pair (its frame no older than the other
  eye's latest) decides it, and a pair steps once. So the law runs at the slower eye's rate.
- **A partner that stalls holds the eyes**: a pair is `stale` when the other eye's match
  arrived more than 300 ms ago (`partnerMs`) or is more than 12 frames older, and a match older
  than 200 ms is `stale` as well. The status reads "match stale".
- **Triggered pairs** also compare exposures: further apart than `skewMs` is "pair skew"
  ([trigger-sync](#trigger-sync)).

## Vergence control law & spaces {#control-law}

Also `Vergence.h`, a pure law. It integrates what the two eyes share and builds both poses
about the ray to the target, rather than steering four angles that noise lets drift apart.

- **DOF.** `pan` = common-mode ray correction x/y (rad); `verge` = inverse-√depth
  parameter (0 ⇒ ∞); `v_shift` = vertical half-shift between the foveas (rad).
- **Error decomposition** (`dL = aT − aL`, `dR = aT − aR`): `pan = (dL+dR)/2`;
  `verge = aR.x − aL.x = 2b(1/Z − 1/z)`; `v_shift = (aR.y − aL.y)/2`. The `v_shift`
  sign is opposite the common-vertical (`pan.y`) one: `v_shift` drives the foveas in
  OPPOSITE vertical directions (`l.y = ray.y + v_shift`, `r.y = ray.y − v_shift`), so
  nulling the differential disparity needs the negated error or `v_shift` winds to its limit.
- **Input space**: projected centres arrive as UNDISTORTED wide-frame
  pixels, so the pinhole of the `lens` parameter turns them into angles. Feeding back on
  the image-MATCHED position (not the calibration-predicted one) lets a constant
  extrinsic offset be absorbed by the loop instead of biasing convergence.
- **It steps only while the mirrors follow.** Each aim carries an answer the planner gives once
  it took the sample: whether an eye follows that track, on that very direction, with the
  output on (`Following` in `Vergence.h`). Without both eyes' yes, or with an answer due for over 100 ms, the node
  goes back to the last pose both took, says `not following`, and sends that pose with each
  pair until it is taken. So a halt, a refusal, a scan, or a lost link or controller integrates nothing,
  and the eyes go on from where they stood.
- **Low score**: the loop steps only on a match that is both above the score floor (`minScore`, 0.15
  by default) and [sharp](../orchestration/vision.md#template-match) (better than noise can score, its
  peak clearly above what is right beside it); otherwise it holds, named
  `low-score`. A lit bar without detail, stray light and a dark scene stop here, so the loop never
  integrates to its limit on them (`test/vergence-pictures.cpp`).
- **An upright edge** as tall as the view (`tall`, of either eye) steps pan along the rows and verge;
  the vertical pan and shift stay.
- **At parallel** verge cannot go back, so scatter would only turn the eyes in: they leave it once the
  running mean of the vergence error over 10 pairs exceeds 0.1°.
- **Which place an eye goes by**, where its view fits in several and the match names
  [the others](../orchestration/vision.md#template-match). Places are seen from the target.
  1. By the matches it may step on, in pictures exposed once the mirrors stand (30 ms after a write
     or the loop's own step), an eye goes by the place nearest to its last one; after an operator's
     write, a new tracker run or pictures that start over, by the one nearest to the target.
  2. A first place, and one further from the last than half the spacing or a quarter of the view,
     counts once it was the nearest in 8 of the eye's last 10 pictures, straying by no more than half
     the spacing or a twentieth of the view; the loop steps once for a new picture of both eyes, and
     turns none by more than an eighth of the view or a quarter of the spacing, be it named only once.
  3. Two places are none when one is about as near as the other: by less than 0.15 of the gap between
     them.
  4. The target repeats while 3 of the last 10 pictures of the eye name another place; the spacing is
     the median of how far off it is.

  An eye without a place holds both: `ambiguous` by rule 3, else `confirming`, which reads `hunting`.
  A wrong place that stays put for 8 pictures is taken. A write that moves neither the target nor the
  pose keeps the places; of a picture's matches the first clear one counts; the 30 ms are an
  estimate from the mirrors' limits: mirrors that take longer give the loop pictures of the way there, and it may never
  lock. `lagMs` tells.
  How well the others score decides nothing. The result says `repeating` (`vergence_repeating`) by rule 4. An eye that starts more than half a period off
  settles on the wrong repeat if nothing else in view tells them apart; the operator's Verge is for that.
- The telemetry `match_left` and `match_right` carry `sharp` and the `rivals`: how far each other
  place is from the match (wide px) and its score, to judge the thresholds on the rig.
- `vergence_eyes` has, per eye and pair: `place`, where its newest match is from the target (wide px),
  `turn`, its commanded turn away from the target's ray (rad), `lagMs`, from its newest step of 2 px
  or more to the first match that showed half of it, and how many `pictures` and `matches`
  it brought so far. Their rates are the fovea's and the wide camera's; their ratio is how often one
  picture is matched. A stray place stays put while its eye turns; a real one does not.
- **The pose is the integral.** Each quantity moves by `gain × error × dt`, with `dt` the time
  since the last step in ms × `sensitivity`, at most 10, and stays within its limits.

### Settled {#lock}

**Settled means: for a second of steps no angle moved by more than 0.05°, and the mean error is
below 0.1°.** The angles are pan, the vergence angle `verge²` and the vertical shift. Anything but
a step starts the second again, except `ambiguous` or `confirming` for up to 5 pairs in a row. A loop that hunts, or stands against a limit short of the target,
is not settled.

`vergence_lock` (`app/lib/vergence/lock.ts`) says it to the view: `locked`, `hunting` (it steps or confirms
a place, and is not settled), `ambiguous`, `low-score`, `stale` (also with no pair for 500 ms), `not-following`,
`held` (by the operator, a drag, the timeout or the auto-tune), or null before the first pair and
without a calibration. The status text names the same states; `tracking` is not one of them.

### Capture-epoch target {#capture-epoch-target}

The error is to where the target was **when the matched frame was exposed**: a strip is two to
four frames old, and against today's target a moving one would look like an error the loop had
not had time to act on. The node keeps its last 256 targets with the time each began to hold;
a frame older than all of them is compared with the newest. The eyes themselves go to the
target of now. The scope opens aimed at the centre of the wide frame; re-opening keeps the
last aim.

### Operator writes {#seed-space}

`set` is a numbered write `{n, point?, dof?}`: the node takes it once, puts the eyes there at
once, standing still, and its results carry `n`, so the session knows which of them came before the
write. A drag writes `point`, and on pointer-down all quantities as zero; a slider, a reset, a
pinned override and the auto-tune write `dof`, which names only the quantities it changes: the
others stay where the law has them. The auto-tune's carry `keep`: the eyes go by the places they
had, in pictures from when the mirrors stand. Releasing an override goes on from the pinned
values.

## Auto-tune {#autotune}

Two-stage gain auto-tune: relay first stage + CMA-ES joint polish, session-driven,
drawer-gated, NEVER automatic.
**Hardware-gated**: both stages are physical experiments (real optics in the loop);
everything below is code-complete + unit/simulation-tested but must be verified on the
hardware rig. Pure core: `relay-tune.ts`, `cma-es.ts`,
`step-cost.ts`, `autotune.ts` (the phase machine over injected hooks — throws
never cross into the session; every failure is a verdict/callback).

- **Entry** (`autotune` command, `{stage: "relay" | "full"}`): requires a
  calibrated triple (the `calibrated` telemetry flag — `ready` alone also
  covers the uncalibrated convert-fallback path), no drag, no generic
  override — refusals surface as a `failed` progress record, never an error.
  An armed/enabled tracker is NOT a refusal: starting a tune DISENGAGES it via
  `disengageAutoVergence`
  (toggle flips off honestly), the same takeover semantics as a Vergence
  Angles slider write. EXCEPTION: a start while a run is LIVE is ignored SILENTLY — a
  refusal record must never overwrite a non-terminal progress record (the
  double-click would flip the UI to "failed", re-enabling the buttons and
  hiding abort while the mirrors still wiggle). Starting enters the
  MANUAL-HOLD machinery (`disengageAutoVergence` — the `-Infinity` window
  latch), so nothing steps and no tracker is followed; status reads "autotune".
- **Sampling** — the run is a solver in JavaScript that reads each pair's per-DOF errors from
  the node's results. It writes `set` and trial gains and lifts `hold` while a candidate
  is measured; samples the
  loop itself would not step on (`clear`) are skipped (a persistent low-score stream FAILS the run closed,
  and an out-of-loop watchdog on the volt-telemetry timer FAILS a run whose
  feed died entirely — both are failures, not aborts: "aborted" is reserved
  for user action).
- **Clock**: tune time = `elapsed-ms × sensitivity` (captured at start), the
  loop's dt frame — relay Tu and the gains from it land in the same
  units the controllers integrate, and tuning durations scale with the loop's
  own timescale.
- **Relay stage** (per DOF: panX, panY, verge, v_shift): square wave about the
  current DOF value, written with `set`. Safety envelope: start half-amplitude = 2 % of the
  DOF's physical range, escalation ×2 bounded ≤ 10 %, every command clamped to
  the range (the node clamps again), and the relay center is
  BIASED just inside a hard limit (the verge-at-∞ case) so the wave stays
  two-sided; a settle window per amplitude level re-references the error mean.
  Conclusion needs N consistent cycles (period + amplitude spread ≤ 35 %);
  Ku = 4d/(πa); gain = Ku/2.2 / (2.2·Tu), the integral term of Tyreus–Luyben. Per-DOF failure verdicts (no-oscillation /
  timeout / under-resolved period) keep that DOF's prior gain — pan takes the
  lower of its two axes' gains (conservative).
- **Polish stage** (`full` only): CMA-ES over the three gains in log10
  space, box-bounded ±1 decade around the relay seed, budget-capped. Each
  candidate: apply gains live (NOT persisted) → settle → scripted target step
  (alternating ±`stepPx` from the pre-tune target) → record the trace → cost =
  `stepCost(panX)` (ITAE + overshoot² + command total-variation, normalized by
  the observed peak — the transport-delay lead-in is harmless) + the other
  DOFs' regulation cost. The PRE-TUNE gains are evaluated first (the
  telemetry `baselineCost` anchor), then the relay seed, then CMA candidates;
  the final gains are the best MEASURED set (seed fallback).
- **Terminal** (done/failed/aborted): done persists the gains into
  `state.tuning`; failure/abort restores the pre-tune
  tuning. Every path restores the pre-tune DOF pose + target, pushes the
  reconstructed pose, and stays in the HELD state ("held") — the user resumes
  control explicitly (drag / tracker re-enable), exactly the manual-hold
  contract above.
- **Interaction precedence** — any user takeover CANCELS the run (restore +
  held): pointer-down, a `setPid` slider write, `reset_vergence`, re-enabling
  the tracker, and a tuning write (which keeps the USER's tuning, only
  resyncing the live controllers). Idle teardown discards silently: candidate gains never reach the next
  activation.
- **Telemetry**: one `autotune` progress record (phase relay/eval/done/
  failed/aborted, DOF + cycles, evals/budget, best + baseline cost, message,
  resulting gains) drives the drawer's Auto-Tune group; reset on idle.

## Actuation {#actuation}

While the mirror output is off the status reads `halted` and the vergence loop does not step; the
next drag, slider write, resume or tracker enable follows the tracks again
([motion session](../orchestration/controller.md#motion-session)).

The session holds a motion lease on both eyes from activation to idle. Each lane follows
its eye's planner track (`TRACK = {L: 1, R: 2}`); the planner turns a track's direction
and distance into that eye's angle (`Geometry::eye`, the `inverseTriangulate` model) and
plans the motion. No JS runs per tick.

- **Follow.** The lanes are told to follow their tracks when the calibration lands.
  The drivers come on only with an accepted follow, and a follow checked with the
  drivers off is held to the resting profile's range: a refusal energizes the lease and
  follows again, and every steer (a drag tick, a DOF change) retries a follow that is
  still refused. The refusal shows as the session fault until a follow is accepted.

- **DOF → eye.** Per-eye direction offset `L = (panX, panY + v_shift)`,
  `R = (panX, panY − v_shift)`, added to the target ray; distance
  `baseline / verge²` (parallel at verge 0). The lease calibration's geometry baseline is
  overridden with the session's resolved baseline, so the realized toe-in is the commanded one.
- **Tracked object.** The `vergence` node holds the
  [IMM predictor](../orchestration/vision.md#imm-predictor): each found result sends both eyes
  the direction and velocity it makes of the object, with the pose of now. A pinned override, a manual
  hold and a freeze stop the law, not the following.
- **Otherwise** each pair, and each write, sends both eyes to the target standing still.
- **`mirror-out`** picks one eye of it (`eye`) and drops what is older than 200 ms: the eyes
  then hold. The lease links the two nodes to the eyes' tracks (`lease.attachTrackSource`) and
  links them again after a reconnect; halting and releasing act in the motion stream.
- **Calibration** rides `openMotionLease`: loaded per controller and after
  invalidation; when it lands the session has the node send its pose again and points the
  lanes at their tracks.
- **Telemetry.** `volt`, `vergence`, `realized_distance` and `L_PX`/`R_PX` come from the
  planner's modelled pose (`lease.poseAt`) on the telemetry tick. A planner fault or a
  refused lease call publishes `fault` (a motion status) for at least 2 s; the status
  reads `<status> — <fault text>` (e.g. `tracking — L Range`) behind a warning glyph,
  with the fault's title as its tooltip. The pose views' range is the controller's
  differential volts.

## Teardown ordering {#teardown}

Disparity-scope is a `defineResourceSession`. Its config reads run in one
`Promise.all` before the lease; `scope.cancelled` is checked after them and after the lease
(which is released if cancelled). `idleSession` is the first defer, so it drains last, and a
throw inside it is reported by the scope while the rest still drains. Activation errors
surface through the resource session's `fail`.

The scope drains in reverse: recorder and capture first, then trigger-sync while the cameras are
still leased, the motion lease (which halts, unlinks the pose links and the two tracks, and drops
the tracks), the taps, the graph, and the camera leases last. A live auto-tune is discarded.

Kept at the code:
- `A2P.C` in the pose telemetry guards the UNDISTORT, not just the triple — it throws
  "Wide camera not calibrated" without it, and an uncaught throw would kill the
  orchestrator on an uncalibrated rig.

## Trigger-sync mode {#trigger-sync}

> **Hardware-gated.** Code-complete + unit-tested only — verify on the hardware rig.

Hardware-triggered L/R pair capture for the scope: both foveas switch to
FrameStart-triggered mode and the session's motion lease runs one native repeating pair
exposure, so each L/R pair exposes simultaneously at a settled mirror pose. Pure decisions live in the shared
`@lib/trigger-sync.ts` core (preconditions, rate window, failure line, op chain
— shared with manual-control) + the module's `trigger-sync.ts` (pair
window/staleness); camera config in
`@orchestrator/camera-trigger` (rides `lease.reconfigure()`).

**Intent vs engagement.** `state.trigger_sync` is USER INTENT — persisted,
renderer-writable, latched. The session ENGAGES only when preconditions permit and
re-tries from the volt-telemetry tick (the preconditions are lazy/async), so a flip
before the controller connects, a controller detach mid-session, or a re-activation all
converge without user action. While intent is on but disengaged, telemetry
`trigger_blocked` carries the specific reason (`triggerBlockReason`, most-fundamental
first): no camera triple leased → no controller connected → mirror output disabled →
the motion calibration is not loaded yet. Two more reasons come from outside
the precondition chain: "session is not active" (an ON-flip while the session is idle /
tearing down) and "engage failed: …" (`engageFailureReason` — the enable error's first
line, truncated, never the raw multi-line message). `trigger` (the engaged readout) is
non-null exactly while engaged; `trigger_blocked` is null when engaged or when intent
is off.

`trigger_blocked` publishes on TRANSITIONS only (the retry tick re-evaluates every
interval; the UI needs edges, not spam), and each new non-null reason is ALSO reported
to the title-bar error tray at the "warning" level (`report("trigger-sync", reason,
"warning")` — the diagnostics `ReportLevel` added for this): the drawer keeps only the
warn-tinted mode selector + a compact "free-run — waiting" status, the tray carries the
detail. Tray warnings coalesce BY SCOPE (one "trigger-sync" row tracking the latest
reason) — a flapping precondition or a varying engage-failure message must never flood
the 50-row ring, which is exactly the failing-rig case the tray exists for; errors keep
exact-match event coalescing and sort above warnings. The transition latch resets at
idle alongside the telemetry, so an identical reason after re-activation re-publishes
(and re-reports) instead of being suppressed.

**Engage sequence** (each step gates the next; a disengage/idle racing an in-flight
engage reverts it via an epoch counter):

1. `enableHardwareTrigger(leases.L)` then `.R` — any failure best-effort disables BOTH
   sides, publishes `trigger_blocked: "engage failed: …"`, and stays disengaged.
2. Budget = `pairTriggerBudget` over both fovea config docs (exposure-authoritative)
   + camera-reported readout floor + the triple's `settleTimeUs`.
3. One repeating exposure on the lease, `{cameras: [L,R], pulseUs: budget.pulseUs,
   afterSettleUs: settle time, everyUs: budget.minIntervalMs × 1000}` (the request from
   the shared `frameRequestFromBudget`); stopping cancels it (`cancelExposure`). The
   pulse is the exposure µs verbatim, never scaled. The lease's exposure records and
   faults feed the `trigger` telemetry at the volt-telemetry throttle; `hz` rolls on ≥1 s maturity windows (`TriggerRateWindow`) — held between
   rolls, null until the first window matures after (re-)engage, since a per-publish
   33 ms window quantizes the rate to 0 or ~30; `pulseMs` = `pulseUs / 1000`.
4. Both fovea config docs are subscribed — an exposure edit re-derives the budget and
   restarts the exposure live.

**Disengage** (intent off / controller detach or replacement / session idle): exposure
cancel → config-doc unsubscribe → best-effort `disableHardwareTrigger` on both leases →
telemetry `trigger: null`. On CONTROLLER DETACH the intent stays latched: cameras
return to free-run, `trigger_blocked` names the reason, and the retry tick re-engages on
the next enabled controller.

**Passive fault gate.** A correctly-configured pair (TriggerMode On / Line3 /
RisingEdge, Line2 ExposureActive out — V0.1 board, `spec/controller/rig.md`) whose trigger
pulse never reaches the cameras' trigger inputs fails every exposure with the same
status and zero frames. `TriggerFaultDetector`
(`@lib/trigger-sync`) watches the exposure outcomes: `TRIGGER_FAULT_STREAK` = 10
consecutive identical-reason failures with no completed exposure in between trip the
gate. ANY completed exposure clears the streak (frames are flowing); a reason change restarts it; `trip` returns the reason exactly ONCE so the
session acts once. On trip the session `report`s an ERROR — not a warning — naming the
reason and the check (`triggerFaultMessage`, e.g. `hardware trigger fault:
every capture failed ("Exposure Timeout") — no camera exposures; check trigger wiring.
Restoring free-run.`), then DISENGAGES back to free-run (the serialized disengage, so
the cameras are restored and the views recover instead of freezing). `trigger_blocked`
carries the compact `triggerFaultBlocked` reason (the tray error holds the detail);
the disengage suppresses its own warning (`warn=false`) so the reason is not
triple-surfaced. NO-FLAP: the intent stays latched but a FAULT latch
(`triggerFaultLatched`) blocks the retry tick from re-engaging — a faulted engage must
not thrash the leases. The latch CLEARS on intent off→on (the user re-arms after
fixing the wiring) and on re-activation (`activateSession`); it is not cleared by a
bare disengage.

The ACTIVE counterpart lives in **manage-cameras** (`testTrigger`, no separate spec
file): the Fovea Pair panel's **Trigger** test fires a SOFTWARE trigger
(`enableSoftwareTrigger` — `TriggerSource=Software` + `camera.softwareTrigger()`) then,
if a controller is connected and the mirrors are free, ONE hardware pulse per camera:
the test leases both mirrors, holds them where they are, and sends
`motion.expose({cameras: [role], pulseUs})` with `pulseUs = max(exposure µs, 5000)`,
restoring free-run after each leg even on throw (retried once; a
still-failing restore reports at ERROR — frozen-preview class). Frame arrival is the
`camera/<serial>/convert` producer's native-probe output `count` diffed across the
trigger (monotonic since producer start). The BASELINE is captured only after the
counter holds still ~200 ms post-flip (bounded ~500 ms) — frames exposed pre-flip but
still in readout/convert would otherwise land after a naive baseline and credit a dead
trigger line; the post-fire wait is `max(1000, exposureMs × 2 + 500)` ms so a long
exposure cannot false-fail. A dead probe row (producer parked) verdicts
`"unavailable"`, never `"fail"`. Verdicts ride `trigger_test: { at, L, R }` telemetry
(reset on idle; the command holds a server-side in-flight latch); a software fail
indicts the camera/stream path, a software-pass + hardware-fail isolates the trigger
wiring — the same fault the passive gate trips at engage. The hardware leg proves the
trigger INPUT chain only (MCU→Line3→exposure→frame); the strobe RETURN line
(Line2→MCU) is only proven by a live trigger-sync engage (strobe edges in the
exposure records).

**Teardown invariant.** `disableHardwareTrigger` rides `lease.reconfigure()`, so the
idle-path disengage is AWAITED at the top of `idleSession`, strictly BEFORE
`releaseLeases` — a released lease has no live handle to reconfigure, and a camera left
in trigger mode has a frozen free-run feed. The engage gate (`triggerEngageAllowed`)
closes at idle start and reopens on activate: the retry timer keeps ticking through the
teardown awaits, and a re-engage there would re-arm the triggers past the disengage.
ORDERING: engage and disengage both ride one FIFO op chain (`createTriggerOpChain`),
so their lease trigger reconfigures never interleave — a fast OFF→ON toggle otherwise
raced enables against in-flight disables (a disable landing last leaves a camera
untriggered while the session reports engaged), and the idle-path awaited disengage
also drains any engage queued ahead of it; preconditions are re-checked after the
chain is acquired. Crash case (no idle ran): a session sets every camera setting it depends on when it
starts; a restore record is a courtesy, not a requirement. Every fresh open puts the
camera into free run (`camera-trigger.ts runFree`): ExposureMode Timed first, because
TriggerMode does not go off under TriggerWidth, TriggerOverlap Off while a trigger is
still armed, then TriggerMode Off. The camera is read back, and one that stays otherwise fails the
start with its serial and the setting ("Camera 24044020 does not run free: …"). A session that
wants triggers writes lines, source, exposure mode and overlap when it arms.

**Trigger mode and the running feed.** A camera's trigger mode changes only while
its acquisition is stopped: the native camera stops a running acquisition, writes the
mode and starts it again (`Arv::Camera::set_trigger` / `clear_triggers`), so a switch
costs a frame or two. A mode written during a triggered exposure reads back as written,
yet the camera may deliver no more frames.

**Strobe lines.** `enableHardwareTrigger` reads the strobe line (and a
bidirectional trigger line) as the camera had it free-running before it
writes Output / ExposureActive; `disableHardwareTrigger` writes it back, so a
camera whose Line2 was an input is an input again after any app that
triggered it. The registry keeps the snapshot in the store
(`camera-trigger-lines/<serial>`) until it is restored: a session that died
triggered leaves it there, and the next fresh open writes the lines back.
An owner that restores the lines itself (Multi Tracking's visit cameras)
forgets the snapshot.

**Overridden settings.** An app that overrides a camera's exposure, exposure
mode, trigger activation or overlap, frame rate, gain, trigger source or pixel
format records the camera's own values first (`camera-settings.ts
recordCameraSettings`; a value recorded twice keeps the first) and drops them
once it has written them back. The record is kept in the store per serial, and
`registerShared` writes any record a dead session left back on the next open,
before `runFree`. Mirror Link, Multi Tracking (and
Calibrate Dynamics' fovea previews, which share its camera snapshot) and the
LED alignment of Calibrate Dynamics record.

**Pair window + staleness while engaged** (free-run pairing is byte-identical — every
check gates on the engaged flag): before the once-per-pair seq gate, the join rejects
epoch-skewed pairs (`pairEpochSkewed`, status "pair skew"): both sides of a triggered
pair expose simultaneously, so their trusted-time `deviceTimestamp`s differ only by
trigger jitter, and HALF the trigger interval (`windowNs = minIntervalMs × 1e6 / 2`)
separates adjacent trigger slots unambiguously. Exactly-window pairs (inclusive bound);
latest-wins recovers a one-sided frame drop on the next arrival. The partner-staleness
AGE bound scales to the trigger cadence — `max(MATCH_STALE_MS, 4 × minIntervalMs)` —
since triggered pairs arrive at the exposure interval, not the free-run frame rate;
the seq-gap bound is unchanged.

## Capture & recording {#capture}

capture-recorder-everywhere. Recording captures the raw L/C/R sensor streams
(advert-verbatim). Capture composes the stacked L/R + center-slice shot over the leased
triple; the degraded `rawTripleShot` writes raw stacks WITHOUT the fovea homography wrap
(the session tracks no per-shot pose to derive H) — stated in `capture_meta`. EXCLUSIVITY:
a recording is refused while a capture shot holds the shared raw pipes, and
vice versa; `busy()` refuses a mid-recording/mid-capture drain. The recorder writes the motion
node's exposure records alongside the streams.
