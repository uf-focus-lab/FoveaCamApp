# Specifications

These pages describe how FoveaCam Duo is designed, how its components communicate, and how each application behaves. For operating procedures, see the [Manual](../manual/README.md).

| Group | Reference |
| --- | --- |
| [Architecture](./arch/README.md) | Design goals, ownership boundaries, process and thread topology, window management, and desktop packaging |
| [Orchestration Interface](./orchestration/README.md) | Orchestrator and node contracts, data exchange, performance metering, and runtime lifecycle |
| [MCU Controller](./controller/README.md) | Serial protocol, hardware wiring, segment playback, triggers, calibration records, state reporting, and recovery |
| [User-Facing Application Logic](./application/README.md) | Interaction standards, shared widgets, application behavior, and calibration records |
