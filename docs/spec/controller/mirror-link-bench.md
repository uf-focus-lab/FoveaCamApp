# MirrorLink scan patterns — bench checklist

The order in which to exercise streamed Mirror Link scans on hardware. The full
hardware-gated checks are in [`rig.md` §MirrorLink scan pass](./rig.md#mirrorlink-scan-pass).
The operator view is [`docs/manual/workflows/mirror-link.md`](../../manual/workflows/mirror-link.md),
and the pattern design is in
[`docs/spec/application/mirror-link-scan-patterns.md`](../application/mirror-link-scan-patterns.md).

## Build

1. **Native core**: `cd core && make`. The hardware-free tests are
   `core/test/run.mjs`; brick tests 63–66 cover the alternating and
   raster-stack pipes.
2. **App**: `npm run app`. The fast checks are `cd app && npx vitest run`
   and `vue-tsc --noEmit`.

## Camera pre-flight

- Each fovea triggers on **Line3** and strobes on **Line2** (`ExposureActive`,
  open-drain, `LineInverter = true`). Run the Manage Cameras Fovea Pair
  **Trigger** test first.
- Note every fovea's exposure settings, frame rate and gain. The scan must
  leave all of them byte-identical on stop and on leaving the app mid-scan.
- Record whether each eye took `TriggerWidth` or the Timed fallback
  (`scan.exposure_mode`).

## Order of bench tests

Stop as soon as a step disagrees, and keep the tray warnings and the controller log.

1. **Ring, defaults.** Start Scan. The hover's `exposures ok` climbs and
   `late`/`missed` stay at 0.
2. **Sawtooth.** Switch to Sawtooth. The sweep follows the axis dial, the valid
   percentage is the planner's (fastest return), and the window sits inside the sweep.
3. **Snake + optical lock** on the LED-strip checker. The lock reaches `locked`.
4. **Refusals.** Raise the amplitude until the control turns red. The tooltip names
   the fault, and the scan keeps running the previous program.
5. **Live edits.** Drag every control for a minute. There are no stops and no
   exposure gaps.
6. **Stall, restore, capture**, as in `rig.md`.
