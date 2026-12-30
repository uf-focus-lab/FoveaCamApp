# Calibration on the controller — behavior spec

The calibration the controller stores for the rig: how the host reads it,
binds it to the open cameras, judges it, loads it, writes it, reassigns a
camera and restores it from the host copy. The wire format is
[`lib/Protocol/Calibration.h`](../controller/serial-protocol.md); store
operations and their limits are in the serial protocol.

## Records {#records}

Source: `app/lib/calibration-codec.ts`

- One table per struct of `Calibration.h` drives both decoding and encoding;
  little-endian, packed. Header 30 bytes, Mirror 124, Steering 388, Camera 44,
  Rig 28, Binding 148. A test checks every size and offset against bytes the
  C++ header produces (`app/test/fixtures/calibration-records.cpp`).
- The CRC is zlib CRC-32 over header bytes 0–25, then the payload.
- A record decodes to `ok`, `badLength`, `badCrc` or `unknownSchema`, in that
  order of checks. Every kind accepts schema 1.
- A record ID is 16 bytes: the 32-hex calibration record ID. All-zero leaves a
  binding slot empty.
- The binding names eight slots: Mirror L, Mirror R, Steering L, Steering R,
  Camera L, Camera R, Camera C, Rig.

## Store {#store}

Source: `app/orchestrator/controller-store.ts`

`ControllerStore` belongs to one connected controller and runs every operation
in order.

- **Sync.** Reads STATE. When the store revision or manifest digest differs from
  the last read (or on request), lists every manifest page and reads every
  record in chunks. A Stale reply restarts the read.
- **Host copy.** Every `ok` record read is kept as bytes, by record ID, under the
  controller's serial (`["controller-records", <serial>]` in the config store).
  Records are never removed from it; one ID keeps the bytes read or written last.
- **Bind.** BIND sends the serials of the open L, R and C cameras (0 for a role
  with none). BINDs keep 100 ms apart; a Throttled reply waits and retries.
  The store re-binds after every write.
- A camera serial is its decimal number; a serial that is not a number binds as
  the CRC-32 of its text.

## Validity {#validity}

Source: `app/lib/controller-calibration.ts` (`calibrationValidity`)

One state for the set, with the first failing role and a reason:

| State | When |
| --- | --- |
| `unknown` | Not read yet, or no controller. |
| `invalid` | The controller ignores its store; the binding record is missing or not `ok`; no BIND in this connection; a role's camera is absent, not open or another; a record the binding names is missing, not `ok` or of a schema this host does not accept. |
| `reassigned` | Otherwise valid, and a role was bound by reassignment and not recalibrated since. |
| `valid` | Every role matches and every named record is present and good. |

Safe mode does not change validity; it refuses writes.

## Loading order {#loading-order}

Source: `app/orchestrator/controller-calibration.ts`, `app/orchestrator/calibration.ts`

- `loadConversions` asks the store first. It BINDs the triple's cameras when
  the last BIND named others. With a `valid` or `reassigned` set bound to
  exactly those cameras, its Steering records give the extrinsic fits (no
  regression refit), its Camera C record the centre intrinsic, its Rig record
  and Steering drift the config values over the local triple config. The
  record has no drift roll; the [local one](../application/calibration.md#drift-storage)
  stays while both name the same pointing.
- An invalid set or a failed read falls back to the local records.
- **One set.** With an empty Steering or Camera C slot the others stand while they name the host's records in
  force. When they name others, the host's records are used, and the controller only gives what the host has not.
- **Waiting records** of this controller count as stored: a set that is owed is the set in force, for every app and
  after a restart, whether the controller has taken it or not. Mirror records count once written.
- `loadMotionCalibration` takes both Mirror records from a valid set over any
  local mirror-dynamics profile.

## Writers {#writers}

Source: `saveToController` in `app/orchestrator/controller-calibration.ts`

- Calibration apps hand their results on save: Steering (fits, drift,
  magnification), Camera (intrinsic), Rig (config values), Mirror (record).
  A result keeps the ID of its host record; one without a host record gets
  `stableHash(canonicalize({kind, subject, payload}))`.
- Writes need a connected controller with the mirror output disabled, not in
  safe mode and not ignoring its store.
- Each record is staged in 224-byte WRITEs and COMMITted; commits keep 100 ms
  apart and a Throttled reply waits and retries. A record replaces the stored
  one of its kind and subject.
- A binding follows: the previous binding's slots with the new IDs, serials
  from the results' cameras, else the open cameras, else the previous
  binding. The controller stamps its revision and clears every reassigned bit.
- **Mirror slots** stay bound whatever steering is saved.
- **Drift** is stored with the steering it was measured on. When the controller's steering is not the host's record in
  force, the drift goes to the controller under that steering's ID, and the host's drift stays.
- **Deferred writes.** `saveToController` answers `saved` or `pending`. While
  the drivers are on (or the controller answers Busy) the records wait, the
  latest per kind and subject; a set the controller got from elsewhere meanwhile
  is not replaced on its own (`newer_on_controller`), only by a save or by
  Resend in Whole Rig. A later save writes them with its own, which count. Every acknowledged disable and autonomous disarm writes them; a
  failed write keeps them. They are kept in the config store
  (`["controller-pending", <serial>]`), so the next connection of the same
  controller, also after a restart, writes them or shows them waiting. Orchestrator
  shutdown writes them after the drivers are disabled and acknowledged, never
  before. Telemetry `store.pending` counts them.

## Serial reassignment {#reassignment}

- An operator action, only while disabled: BIND with the reassign flag for one
  role writes the open serial into the binding and keeps the record IDs. The
  controller raises the binding revision and marks the role.
- The set then reads `reassigned` until a new binding is committed.

## Restore and format {#restore}

- Restore writes back the binding the controller was last seen with
  (`["controller-last-binding", <serial>]`; in a host copy of before that was
  kept, the one of the highest revision, which a format restarts) and every
  record it names, then the binding. A missing record fails the restore
  before the binding is written.
- Format erases the store (disabled only).

## Session surface {#session}

Source: `app/orchestrator/sessions/controller.ts`, contract `controller`

- After connect the session syncs the store and binds the cameras whose stored
  role is L, R or C. Disconnect drops the store.
- Telemetry: `calibration` (state, role, reason), `binding` (revision,
  reassigned bits, per role the bound and open serial, BIND result and
  reassigned flag), `store` (revision, digest, safe mode, ignored, records with
  status, bound, host copy and local-record flags).
- Each new state of a store that was read is kept as `["controller-last-seen", <serial>]` (time, firmware,
  revision, validity), for the Welcome window, which opens no controller.
- Commands: `refreshStore`, `readRecord(id)`, `reassignCamera({role, serial})`,
  `restoreStore`, `formatStore`.
- Recordings carry the binding revision and reassigned bits of the connected
  controller in their session metadata.
