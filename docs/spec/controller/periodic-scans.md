# Periodic scan authoring and host compilation

MirrorLink accepts a single periodic phase producing an `(x,y)` angular offset:

`offset(phase) = dc + Σ[cos[k] cos(2π k phase) + sin[k] sin(2π k phase)]`.

Coefficients are vectors in the **wide angular offset** frame, in radians. They
do not contain the aiming center, stereo distance, vertical shift, eye trim or
angle-to-voltage calibration. Those transforms remain on the host and are
evaluated at every compiled sample, including triangle and sawtooth interiors.
An ellipse is exactly one angular harmonic. The voltage path after nonlinear
calibration generally contains additional harmonics.

## Authoring API

Invoke the MirrorLink command `setFourierScan` through the session client or the
[Agent API](../orchestration/agent-api.md). For HTTP, POST to
`/agent/v1/instances/{id}/sessions/mirror-link/commands/setFourierScan` with this body:

```json
{
  "argument": {
    "side": "L",
    "shape": {
      "version": 1,
      "frame": "wide-angular-offset",
      "units": "rad",
      "periodUs": 20000,
      "dc": { "x": 0, "y": 0 },
      "harmonics": [
        { "k": 1, "cos": { "x": 0.01, "y": 0 }, "sin": { "x": 0, "y": 0.005 } },
        { "k": 3, "cos": { "x": 0.0002, "y": 0 }, "sin": { "x": 0, "y": -0.0001 } }
      ]
    }
  }
}
```

Removing the `k:3` entry gives an ellipse with radii `0.01` and `0.005` radians.
There can be up to 64 unique integer harmonics, with `k` in `1..64`. All
coordinates must be finite. The full period is an integer in
`512..2000000` microseconds. The 512 µs minimum leaves eight integer timestamps
per cycle of harmonic 64. MirrorLink lengthens the period if needed to respect the
fovea camera’s frame-rate limit, using the slower camera when the controls are linked.
Malformed command input is rejected before settings are changed. An empty harmonic list
is a constant offset.

To restore the named preset, invoke the same command with
`{"argument":{"side":"L","shape":null}}`.

The shape is persisted as `scan_profiles.L/R.scan_fourier`; the shared
`scan_fourier` field aliases Left. With `scan_synced:true`, an edit applies to
both eyes. With linking off, only the named eye changes. Relinking copies the most
recently edited eye to both, including its custom shape. The named preset values stay available:
clearing the shape restores their values. `scan_mode` selects the remembered
preset/gain context while a custom shape is active; its geometry and sweep timing
do not affect the custom path.

The authored `periodUs` always means **one full waveform period**. Legacy
`scan_hz` retains its existing meaning: ellipse/saw period is `round(1e6/hz)`;
triangle period is `2*round(1e6/hz)` because its Hz value counts one sweep. A
custom shape overrides `scan_hz`, axis, amplitude and ratio. `scan_invert` still
negates its complete offset, including DC. Custom scans use one exposure marker
from `scan_window`, as fractions of their full period; triangle windows and flip
rules are bypassed even if the remembered preset is triangle. Exposure-only
delay still applies. `scan_phase` shifts the schedule epoch of mirror and
exposures together, and never rotates the authored coefficients.

Exposure placement uses signed microseconds in `[-2000000,2000000]`. Triangle
profiles additionally accept `tri_exposure_delay_us:[rise,fall]` (default `[0,0]`):
each marker's offset is applied after Timed-camera duration handling and before
the shared `scan_exposure_delay_us`. Marker identity and flip direction remain
attached to their originating sweep. `tri_window_sync` copies both rising window
and rising offset to the falling marker. The scope can move an entire exposure
or either edge by updating one complete `scan_profiles` object atomically.

Arbitrary custom paths currently have no supported chip-decoder geometry.
Enabled decoder panes report this explicitly and clear stale results; decoding
is skipped for that eye until its custom shape is cleared. Named presets retain
their existing decoder behavior, including ellipses authored internally as H1.

## Compiler and execution

`periodic.ts` is independent of controller and MCU protocol implementations. It
samples the angular path, calls the existing center/vergence/eye-trim/A2V chain,
checks finite values and range, and refines the voltage table. Initial density is
at least 128 samples and at least eight times the highest angular harmonic.
Quarter-segment probes at integer microseconds estimate the maximum per-axis
voltage interpolation error. The default target is `0.003 V`; compilation fails
if the target cannot be met within the backend's sample budget.

Firmware 2.4.0+ receives compact per-eye uniform tables where supported:
`TrajectorySpec.uniform:true`, exactly one eye flag, and
`tOffsetUs = round(k*periodUs/N)`. Offsets are evaluated at each rounded time's
phase, matching firmware interpolation. The compact maximum is 2048 samples per
eye, with four fixed banks totaling 64 KiB for active and replacement tables.
Known older supported firmware uses timestamped tables, bounded to 1024 samples
per eye so both eyes and replacement banks fit the shared 4096-point pool.
Upload errors do not trigger a speculative backend retry.

Triangle commands remain exact piecewise angular ramps; the host calibrates
their interiors instead of interpolating only calibrated endpoints. Sawtooth
uses a distinct terminal endpoint at `t = P` on firmware 2.5+, for an
instantaneous commanded reset (`compilation.resetDurationUs=0`). Older supported
firmware retains the `P-1 µs` endpoint and one-tick commanded return
(`resetDurationUs=1`). Both use timestamped tables and are never silently
replaced by a truncated Fourier series or a longer return. The physical return still follows
the controller's low-pass response.

Custom paths reject voltages outside the controller envelope, including DAC
electrode rails: the effective differential-axis limit is
`min(dv,2*bias,2*(200-bias))`. Named presets
retain their historical saturation behavior, now explicitly reported in the
compilation metadata. The recorded interpolation estimate then describes the
saturated voltage path.

`telemetry.scan_eyes.L/R.compilation` and capture metadata contain `authoring`,
`backend`, `sampleCount`, `periodUs`, `grid`, `estimatedMaxErrorVolts`,
`toleranceVolts`, `saturated`, `maxRequestedVolts` and `voltageLimit`. The error is a **sampled numerical voltage estimate**;
it excludes DAC quantization, angular/pixel reconstruction error and physical
mirror dynamics. No unmeasured dynamic correction is applied. Optical chip-pitch
measurements remain necessary to assess physical scan uniformity.

Capture metadata keeps confirmed and requested settings separate. `scan_profiles`
and `pattern` describe the last confirmed applied builds while scanning;
`requested_scan_profiles` and `requested_pattern` describe current editor intent.
`scan_provenance.eyes.L/R` records each applied profile, compilation, aiming
context, revision, run identifier, controller trajectory identifier, start epoch,
confirmation time and the last matching controller frame outcome. A retuning eye
can be stopped while its old confirmed profile remains recorded, indicated by
`state_at_capture:"awaiting-retune"`.

The provenance scope is explicitly `applied-at-capture` with
`exact_frame_match:false`: raw stack frames are not joined to controller frame
outcomes, and can span a retune. The last controller observation provides useful
table/frame identifiers without claiming that it identifies every captured raw
frame. No applied profile is claimed while idle. Legacy aiming fields and
`requested_aiming_context` describe current demand; applied aiming snapshots live
alongside each confirmed eye build.

## Scope telemetry

`telemetry.scan_scope.L/R` contains `periodUs`, `points:[{tOffsetUs,x,y}]`, applied
`markers:[{tOffsetUs,pulseUs}]`, `neutral:{x,y}`, `calibrated`, `error`, and
`compilation`. The full cycle is `periodUs` (both sweeps for triangle). Repeat the
points periodically to draw a view such as `[-0.5P,1.5P]`. Points are sampled from
the compiled voltage table and centered on the settled demanded-location neutral
pose: `clamp(voltsFor(anglesAt({x:0,y:0})))`. Zero preset amplitude therefore draws
zero on both axes. Authored DC remains visible as an offset from that neutral.

The plot retains every compiled sample timestamp (up to 2048) plus exposure edges
and the sawtooth's terminal `P` endpoint on firmware 2.5+ (the `P-1`
return knot on older firmware). It therefore preserves voltage harmonics
introduced by nonlinear calibration rather than aliasing them onto a smaller
display grid. `compilation.sampleCount` reports the executable density. Idle previews use the
same compiler; active scopes use the committed table and its neutral snapshot.
Voltage compilation is cached by calibrated aiming state, waveform shape and
period, controller envelope and backend. Window edges, schedule/exposure phase,
triangle marker offsets and Timed-camera pulse changes only rebuild inexpensive
timing metadata around the same sample array. Compilation is not run per capture frame.
Without calibration the scope is null. Compilation errors provide an empty point
list and an actionable `error` string.
