# Orchestration Interface

An app session acquires resources through the orchestrator, composes typed processing nodes and publishes the resulting streams and telemetry. The renderer issues commands and subscribes to results through the session contract. The orchestrator owns session lifetime, including releasing its resources when the window closes.

| Interface | Contract |
| --- | --- |
| Design and lifetime | [Sessions and resource scopes](./sessions.md), [runtime lifecycle](./orchestrator-runtime.md), [typed stream node graph](./stream-graph.md) |
| Orchestrator | [Client protocol](./orchestrator-protocol.md) for startup, requests, topics and progress, plus the [local Agent API](./agent-api.md) |
| Process nodes | [Graph topology](./graph.md), [vision workers](./vision.md), [controller and motion nodes](./controller.md) and the [motion stream's units](./motion-stream.md) and the [virtual core](./virtual-core.md) that tests them, [capture and recording nodes](./capture-recording.md) |
| Performance | [Workload meters and native probes](./metering.md), [profiler graph and workload views](./profiler-graph.md) |
| Data exchange | [Pipe broker](./pipes.md), [frame surface of a window](./frame-surface.md), [native SHM pipe](./core-pipe.md), [native port/pipe](./core-port-pipe.md), [config store](./store.md), [accessory connector](./connector.md), [recording container](./recorder.md) |

Session topics carry command replies, telemetry and one-shot frames. Shared-memory pipes carry live pixel streams. The recording sink writes selected streams and session metadata to disk. See [stream and subscriber lifetime](./core-streams.md), [frame processing bricks](./core-frame-bricks.md), and [native trackers](./core-trackers.md) for their underlying contracts.

## No JavaScript in the sample path {#sample-path}

No JavaScript between a sensor sample and the mirror command or recorded frame it causes. Pixel work, matching, control and frame-to-exposure joins that sit on that path belong in native nodes; JavaScript composes them, edits their parameters and reads their results.

Known deviations:

| Path | JavaScript in it |
| --- | --- |
| MirrorLink vergence | Native nodes `template-match` → `vergence` → `mirror-out`; the session writes parameters |
| Vision workers | A 2 ms timer polls the rings (`app/orchestrator/pixel-ingress.ts`) |
| Multi Tracking | The renderer joins frames to exposures and copies each frame (`app/modules/multi-fovea/frame-routing.ts`) |
