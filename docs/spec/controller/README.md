# MCU Controller

The host sends mirror actuation and capture commands over USB serial. The Teensy firmware owns the timing of mirror updates, camera trigger outputs and strobe sampling. The host [controller node](../orchestration/controller.md) presents that state to application sessions.

| Topic | Reference |
| --- | --- |
| Protocol and state transfer | [Wire protocol](./wire-protocol.md) covers packet framing, correlation, clock synchronization, position streams and synchronized capture replies. |
| Firmware behavior and recovery | [Serial handler behavior](./serial-protocol.md) covers command dispatch, mode ownership, state snapshots, and failure and reset behavior. |
| Timed actuation | [Periodic scan authoring and compilation](./periodic-scans.md) and the [execution benchmark](./periodic-benchmark.md) |
| Hardware integration | [Camera and controller wiring](./rig.md), [V0.1 board migration](./board-v0.1-migration.md), and [MirrorLink bench checklist](./mirror-link-bench.md) |

For the operator's controller connection and mirror recovery controls, see the [desktop app title bar](../../manual/getting-started/desktop-app.md#title-bar).
