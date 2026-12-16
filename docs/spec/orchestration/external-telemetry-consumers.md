# Shared telemetry in app sessions and bundles

An orchestrator can use the main process's telemetry history through
`app/orchestrator/external-telemetry.ts`. Each app instance uses the same
topic history. Creating a consumer does not connect to the utility HTTP
listener or activate an app session. An entry published locally with
`externalTelemetry.publish(topic, { payload, publishedAt, metadata })`
carries the main-assigned `source.instanceId` and `source.transport: "app"`.

```ts
import { externalTelemetry } from "@orchestrator/external-telemetry";
import { blinkCodeStripPattern } from "@lib/telemetry/blinkcode";

const strip = blinkCodeStripPattern("206ef13165a4");
const exists = await externalTelemetry.exists(strip);
const newest = await externalTelemetry.latest(strip);
const lastStopped = await externalTelemetry.find(strip,
  entry => entry.payload.state === "stopped");
const history = await externalTelemetry.findAll(strip,
  entry => entry.payload.state === "active", { order: "oldest", maxMatches: 20 });

const watch = externalTelemetry.watch(strip, update => {
  // Covers entries, clears, delivery gaps and unrecognized payloads.
  updateDisplay(update);
});
const seed = await watch.ready;
// Register watch.dispose with the owning app resource scope.
```

Plain topic strings return arbitrary JSON payloads. Typed topic descriptors
validate the payload before delivering it to the app. `latest` checks the
single newest entry. A typed `latest` returns `null` for an unrecognized
payload, so a history search is never mistaken for current state.
`find` and `findAll` evaluate JS predicates locally over bounded pages pinned
to one epoch and watermark. Default order is newest first. The `findAll`
result includes `gap` for incomplete retained history and `truncated` when
the match limit or a concurrent history change stopped the traversal. A
`find` that could not finish its retained range and found no match rejects.
`query` provides the declarative filter surface shared by the HTTP and
WebSocket transports.

`watch.ready` contains the latest entry and the main-store watermark at
subscription time. Each normal update follows that seed. Bursts that exceed
the per-watch pending limits surface an explicit `gap` with the latest lost
sequence and discarded count. A typed watch emits `unrecognized` with the
entry's canonical position when its payload fails validation.
`dispose` releases the subscription.
`await watch.finish()` releases it after draining the bounded IPC backlog.
Internal snapshots and recordings also accept direct-child selectors such
as `blinkcode/strip/*`. A family watch seeds all matching topics with retained
entries in one main-process operation, then delivers updates on concrete topics,
including topics first published after the watch starts. Delivery gaps refer
to the selector as a whole. Public HTTP and WebSocket routes use concrete topics.

## Capture

The capture helper automatically snapshots `blinkcode/strip/*`. A session can
provide its own `externalTelemetry: { client: externalTelemetry, topics: () => [...] }`
selection. An empty selector list disables attachment. At each shot request,
the main store resolves the selectors and takes the snapshot atomically. The
save path uses that held snapshot. An empty result contains `selection: []`
and the requested selectors in `topics`. A request failure contains `topics`
and `error`. Each retained entry includes topic, epoch,
sequence, publisher wall time if provided, receive wall time and source
identity. The resource includes capture-request wall and native-steady
timestamps and distinguishes a new shot from a snapshot of displayed pixels.

The file is `external-telemetry.json` for a standalone capture. Tagged raster
shots save under `external-telemetry/` and each document includes its shot tag.
Preview and Quick Capture also attach the frozen snapshot. A preview
snapshot documents state at the preview capture request, which may be later
than the displayed frames' acquisition.

MirrorLink's decoder inspector freezes its telemetry alongside the clicked
frame and writes it under `externalTelemetry` in the image's JSON metadata.
Each frame in a Checker collection also stores `externalTelemetry`.
The app requests that snapshot alongside the decoder pixels
for the sampled frame sequence. Its request timestamps describe when the app
requested the snapshot. The frame's source timestamps describe acquisition.

## Recording

Pass the same selection to the recording service or raw recording helper.
Selectors are fixed at start. A family selector can discover new topics
during the recording. The native recorder embeds the
`external_telemetry` channel in the `.fcap` file with schema
`fovea.external_telemetry.v1`. Selected exact topics and retained members of
a selected family start with a `seed` (entry or `null` and watermark).
Later documents are `entry`, `clear`, `gap` or `unavailable`. The normal stop
path drains each watch before
finalization. The native writer uses its monotonic clock for message
`logTime` and `publishTime`, on the same axis as the frame channels. The
payload preserves the app's `observedAtSteadyNs`, the canonical entry's
`receivedAt`, and publisher `publishedAt` if supplied. Entry positions are
`(epoch, seq)`. MCAP sequences count submissions to that channel, including
rejected documents, so gaps can show drops independently of the main store.

## BlinkCode strip pattern

The BlinkCode WebUI publishes to `blinkcode/strip/<serial>`, with the strip
master's serial as both the topic suffix and `payload.boardId`. FoveaCam
discovers these topics automatically for captures and MirrorLink recordings.
It saves the latest committed entry per retained strip topic, including stops,
uncertain observations and unrecognized payloads. Entry sequence defines
commit order. A report can be republished with its original observation time
and job ID. Consumers can validate the latest payload against the version and
serial with `blinkCodeStripPattern(serial)`.

An example publish envelope for a physical strip after chain confirmation
is below. `publishedAt` is the publisher's Unix time in milliseconds.

```json
{
  "publishedAt": 1770000000000,
  "payload": {
    "version": 1,
    "boardId": "strip-master-1",
    "jobId": "upload-307",
    "generation": 307,
    "state": "active",
    "confirmation": "chain",
    "pattern": {
      "kind": "packed",
      "leds": 8,
      "segments": 2,
      "periodUs": 2000,
      "rowMaskBase64": "qlo="
    }
  }
}
```

Packed bytes are the submitted segment-major LED masks, MSB first, with
`ceil(leds / 8)` bytes per segment. For a procedural checker use
`{kind:"checker", leds, activeLeds, rows, dutyBp, periodUs, invert}`.
Publish the actual applied parameters and timing when the device confirms
activation. Use `confirmation: "master-only"` if the result only establishes
the master's action. On an ambiguous activation or stop, use
`state: "uncertain", confirmation: "unknown"` with an optional
`attemptedPattern`. Acknowledged stops use `state: "stopped"` and the
actual confirmation scope. Use a new job ID for each operation and include
the generation when the device reports one.

The last entry represents a past observation. Read its timestamps, board ID
and confirmation, and require freshness suitable for the experiment before
using it as present-state evidence. Clear, gap, uncertain, stopped, and
unrecognized latest data are all reasons to invalidate a previously shown
active state. No report proves optical output at a particular exposure.
