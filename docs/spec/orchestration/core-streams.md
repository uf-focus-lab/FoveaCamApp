# core Stream / Subscriber lifetime

Behavior spec for `core/lib/Stream/Stream.h` (`Stream<T>` publisher +
`Subscriber<T>`). These are the teardown-safety rules that prevent a family of
reintroduction bugs — the code carries `// spec:` pointers back to the anchors
below. Nothing here is aspirational; every rule prevents a specific crash/hang.

`Stream<T>` runs one producer thread that fans a payload out to N subscribers
under `mutex`. `Shared<Stream>` is intentionally unsupported (add it in a derived
class if ever needed). A subscriber can be ejected from BOTH ends: the stream
pops all subscribers on crash/terminate; a subscriber pops only itself when
destructed from the subscribing end.

Create subscribers with `subscribeTo<Concrete>(stream, args...)`. The factory
finishes constructing the concrete subscriber before allowing the producer to
dispatch to it. The returned `Subscription` disconnects before deletion, and
its deleter is retained if ownership moves into a `std::shared_ptr`.

## A brick's thread does its own work {#threads}

Source: `init` in `core/addon.cpp`, `core/include/Crew.h`

**A brick does its work on its own thread, and nothing spins while it waits.** OpenCV's own
pool is off in every process that loads the addon (`cv::setNumThreads(1)`): it gives each
picture operation to one worker per core, and each worker then looks for more work in a busy
loop; with several cameras the next operation always arrives before the workers sleep.

**A brick that would need more than half its frame period cuts its picture in four bands** and
does them with a `Crew`: three helpers of its own that sleep between pictures. These are the
wide `undistort` and `stereo` (`sgbm` in mode `3way`). `stereo`'s bands overlap as OpenCV's own
stripes do, so its map differs from the whole one near the seams by no more than noise. The wide
camera's marker detection (7 ms) is also past the half, but reads only the newest frame: it
detects fewer frames per second and nothing waits for it.

Measured on an M1 Max with Disparity Scope's graph on synthetic cameras (wide 100 fps, foveas
50 fps, 1440×1080), busy ms per frame:

| | OpenCV's pool | One thread | Now |
|---|--:|--:|--:|
| wide `undistort` (remap) | 5.6 | 8.0 | 2.9 |
| fovea `undistort` (warp) | 8.3 | 6.4 | 6.4 |
| `scale` | 1.7 | 1.8 | 1.7 |
| `stereo`, matched at 1/4 | 6.0 | 10.5 | 4.7 |
| cores of the process | 3.3 | 1.9 | 2.1 |

A `stereo` of 720×540 with 64 disparities alone takes 13 ms, 36 on one thread, 12 with a pool
of four.

## Thread names and dispatch cost {#dispatch-cost}

A stream's thread carries its node id (`threadName()`), else the class name.
Names over the platform limit (63 characters on macOS, 15 on Linux) keep their
tail.

`Stream::dispatch` opens a `Meter::DispatchScope` when `dispatchMeter()` returns
the thread's own `ThreadMeter`. Inside it, each subscriber charges its cost to
that producer: the shared copy (`tap`) and the number of consumers handed it
(`taps`), ring writes, copies a recorder had to make (`record`), the wait on a full
FIFO and the frame's age when the pipe took it. The scope is flushed once per frame, so a
meter still has one writer. A meter shared by several threads must not be
returned. A brick that renders inside a subscriber's callback has that render in
its own `busyMs`, not in the dispatch cost. `busyMs` and dispatch never overlap; a
raw brick renders nothing, so it reports dispatch only.

Both reach JavaScript as `dispatch` and `frameAge` in the probe snapshot
([profiler view](./profiler-graph.md#workloads)).

## Demand {#demand}

**A brick produces at the highest rate its consumers can use, and sheds the rest
before it renders.** Each subscriber states `wantedHz()`; `Stream::demandHz()` is
their maximum, and a brick passes its own demand to its input. The default is every
frame, so a recorder, a tracker, a control loop and a JS worker always get every
frame. Only a view states a rate, its display's ([`usePipeView`](./pipes.md)). The camera is never throttled or
triggered for it; frames are shed after capture.

`Demand::Shed` keeps one frame per `1/hz` slot of the frames' own clock and lends one
slot either way. An irregular or triggered source therefore loses nothing while it is
no faster than the rate. A faster one never has a slot to lend and keeps the first
frame of each slot, so two eyes shed the same instants and a second brick at the same
rate sheds nothing more. A shed frame is not a drop.

A brick whose output depends on every input frame (`alternating`, `raster-stack`)
demands every frame whatever its own consumers want.

## lost-wakeup {#lost-wakeup}

`shutdown()` sets `flag_terminate` UNDER `mutex`, then `notify_all`.
`wait_activate()` evaluates its predicate (which reads `flag_terminate`) while
holding `mutex` and then atomically unlocks+sleeps in `unfreeze.wait()`. If the
flag were flipped + notified WITHOUT the mutex, the notify
could land in the gap after the parking thread read the flag as false but before
it blocked — a lost wakeup: the producer sleeps forever and the `thread.join()`
hangs, the orchestrator never exits, and hardware stays armed. A hung teardown
violates the quiescence invariant as badly as an aborted one. Flipping the flag
under `mutex` serializes against the predicate check, so the `notify_all` is
never lost.

## eject-and-drain {#eject-and-drain}

The destroyed-mutex race. After `shutdown()` joins
the producer thread, THIS stream's own thread can never touch `mutex` /
`subscribers` again. What remains is a cross-thread `Subscriber::close()` racing
our destruction: on a CLEAN shutdown (unlike `crash()`), without ejection the base
would leave every subscriber's back-pointer intact — so a subscriber destroyed AFTER us
would `close() -> unsubscribe()` and lock a freed `mutex`. `eject_all_and_drain()`
closes this in two moves, both BEFORE `~Stream` frees `mutex`:

1. **eject** — close each attached subscriber under the stream mutex and the
   subscriber's state guard, clearing its back-pointer before calling
   `onClose()`. A later `close()` skips `unsubscribe()`.
2. **drain** — spin-wait (`yield`) until `closes_in_flight_` reaches 0, i.e. any
   `close()` already past its null-check and in flight toward `unsubscribe()` has
   finished touching `mutex`.

Idempotent (a re-entry finds an empty set and a zero counter); teardown path
only, never hot. Lock order matches the publisher fan-out (stream `mutex` FIRST,
then each subscriber's state guard) — never the reverse — so it
cannot deadlock against `Subscriber::close`, which takes ONLY the state guard,
then an atomic, then releases before reaching for `mutex`.

`closes_in_flight_` counts `Subscriber::close()` calls that have
captured a LIVE pointer to this stream (under the subscriber's state guard) and
are in flight toward `unsubscribe()`. The increment lands while the pointer is
provably live (see [lifetime-order](#lifetime-order)); the decrement follows
`unsubscribe()`. It is never contended on the hot path.

## lock-order {#lock-order}

`Subscriber::close()` must NOT hold the state guard across the call into
`Stream::unsubscribe` (which takes the stream `mutex`). The publisher fan-out in
`Stream::loop()` holds the stream `mutex` first, then takes each subscriber's
state guard — so holding the state guard while reaching for the stream mutex is
the opposite order and deadlocks. Close captures and clears the stream pointer
under the state guard, releases the guard, then unsubscribes.

1. `push()` is still never called on a closed subscriber: the fan-out checks
   `ref->isActive()` under the state guard, and once the stream is nulled (under
   that same guard) a concurrent fan-out skips this sub.
2. No use-after-free: `unsubscribe()` blocks on the stream mutex, which the
   fan-out holds for its entire iteration; so this subscriber cannot be erased
   while the loop might still dereference it. The deleter waits for
   unsubscription before starting the destructor.
3. Double-close stays idempotent: a second call sees `stream == nullptr` and
   returns early.
4. Stream-side close retains the state guard through `onClose()` so the
   deleter waits for the hook before it sees the cleared back-pointer. The
   stream already holds its mutex and removes the entry directly.

`onClose()` can wake native consumers and enqueue settlements through the
dispatcher while it is available. The hook runs on teardown paths, so it must
avoid direct JavaScript callbacks, avoid acquiring the stream mutex or the
subscriber state guard, and finish without throwing.

## lifetime-order {#lifetime-order}

The destroyed-mutex race, subscriber side. The
[lock-order](#lock-order) reorder releases the state guard before locking
`stream->mutex`, so nothing intrinsically keeps `stream` ALIVE across the
`unsubscribe()` call — a concurrent `~Stream` (owning brick teardown) could free
`stream->mutex` in that gap, and `unsubscribe()` would then lock a destroyed
mutex (macOS libc++ `std::mutex` reports EINVAL → `std::system_error` thrown from
a `noexcept ~Subscriber` → `std::terminate`). Closed by pairing with
[eject-and-drain](#eject-and-drain):

- Before `~Stream` frees `mutex`, `shutdown()` nulls EVERY subscriber's
  back-pointer under that subscriber's OWN state guard. So the only way to
  observe `ref->stream != nullptr` while holding the state guard is that the
  eject has NOT yet processed us — which (because it needs this same guard) means
  it is blocked behind us and cannot have advanced to free the stream. Therefore
  `stream` is provably ALIVE at the `closes_in_flight_` increment.
- We bump `closes_in_flight_` WHILE STILL HOLDING the state guard (a plain
  atomic — no lock, so the lock order is untouched). The
  [eject-and-drain](#eject-and-drain) drain refuses to return (and thus `~Stream`
  refuses to free `mutex`) until this count is 0, i.e. until our `unsubscribe()`
  and its matching decrement have completed. A `close()` that arrives AFTER the
  eject sees `stream == nullptr` at the guard and never increments.

## assert-shutdown {#assert-shutdown}

`~Stream` aborts if the producer thread is still joinable: the thread may call
into derived-class virtuals, so derived destructors MUST call `shutdown()` before
their own members are destroyed. Checked at the base to avoid hard-to-debug UAF.
