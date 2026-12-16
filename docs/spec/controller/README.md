# MCU Controller

The host sends mirror actuation and capture commands over USB serial. The Teensy firmware owns the timing of mirror updates, camera trigger outputs and strobe sampling. The host [controller node](../orchestration/controller.md) presents that state to application sessions.

| Topic | Reference |
| --- | --- |
| Protocol and safety | [Controller protocol 3.0.0](./serial-protocol.md) covers wire framing, motion, capture, clock synchronization, the host lease and recovery. |
| Timed actuation | [Periodic scan authoring and compilation](./periodic-scans.md) and the [execution benchmark](./periodic-benchmark.md) |
| Hardware integration | [Camera and controller wiring](./rig.md), [V0.1 board migration](./board-v0.1-migration.md), and [MirrorLink bench checklist](./mirror-link-bench.md) |

For the operator's controller connection and mirror recovery controls, see the [desktop app title bar](../../manual/getting-started/desktop-app.md#title-bar).
