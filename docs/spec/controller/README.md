# MCU Controller

The host streams each mirror's path as timed cubic segments and schedules camera triggers ahead of time over USB serial. The Teensy firmware plays the segments from a fixed-rate tick, fires the triggers, samples the strobes, enforces the electrical limits and keeps the calibration records. The host [motion node](../orchestration/controller.md#motion-node) owns the stream and presents it to application sessions.

| Topic | Reference |
| --- | --- |
| Protocol and safety | [Controller protocol 4.3.0](./serial-protocol.md) covers framing, segments, triggers, exposure records, the lease, calibration records and recovery. The host requires firmware 4.3.0 exactly. |
| Hardware integration | [Camera and controller wiring](./rig.md) and [MirrorLink bench checklist](./mirror-link-bench.md) |

For the operator's controller connection and mirror recovery controls, see the [desktop app title bar](../../manual/getting-started/desktop-app.md#title-bar).
