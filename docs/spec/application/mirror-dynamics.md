# Mirror Dynamics

**Calibration → Mirror Dynamics** opens in [live calibration](../../manual/workflows/calibrate-dynamics.md).
The rig must be idle at neutral with a verified 120 Hz controller filter.
In auto alignment the wide camera samples five phases of the emitter.
The app looks for one repeatable, compact change above scene noise before
energizing the mirrors. It converts the measured pixel to a calibrated
bearing, searches for convergence and refines the aim in each fovea.
Sweeps start and end at the resulting pose. Cleanup restores neutral
before removing drive that the measurement enabled.

The app acquires short trigger-width exposures at varied phases of the
free-running LED. Each eye supplies raw spot centroids and actual shutter
edges. Dark frames constrain the pulse clock too.

## Frequency response

The 120 Hz study measures a complex 2×2 transfer matrix in sensor pixels
per differential drive volt for each eye at 5, 10, 20, 30 and 40 Hz.
The controller’s scheduled start is the phase origin. At each angle and
frequency, fit a local PWM clock from both bright and dark shutter
intervals across 12 eight-marker visits. Reject clipped pulses. Fit each
image coordinate against a constant, sine and cosine at the commanded
frequency. Scale the input for piecewise-linear interpolation of the knots.
The X and Y drives give the two matrix columns.

Project onto each input’s low-frequency image direction to account for
camera inversion. Convert lag angle to time by dividing by angular
frequency. Regress this phase delay on frequency squared. The intercept
is the low-frequency limit of the combined chain. The JSON field
`excessUs` subtracts that intercept from each measured delay. A separate
measurement of command timing or plant delay is needed to attribute the
constant part to electronics alone.

Validation excites the two diagonal axes and all four 10 Hz triangles.
The model superposes the X and Y columns according to the commanded
direction. For triangle validation the 10 and 30 Hz weights are 8/π²
and −8/(9π²). Only the static image offset is fitted to the validation
data. Report Euclidean RMS position error in pixels over full pulses.
The `fovea.mirror-frequency-response/v1` export is a diagnostic at this
operating point. No fit changes a controller setting or authorizes a
filter change.

## Quick timing

The quick timing experiment uses a triangular drive about the verified center with 50 ms
per arm. Twenty-six visits per axis request eight exposures per selected eye each.
A single-eye run leaves the other mirror at neutral and produces only a
side-specific diagnostic.
The estimator fits an optical clock over both axes, rejects partial pulses
and excludes the rounded reversals. A usable visit contains flashes in both
directions. Centering the position, absolute time from reversal and direction
within each visit removes any common shift of the spot between visits.
The fit estimates a slope and a signed direction offset. Dividing the offset
by the slope gives the effective delay. The app requires at least 12 paired
visits and independently fits every third one for validation. Both fits must
resolve the delay with less than 250 µs of equivalent residual scatter.
The shared correction must agree with each channel within 250 µs including
the fit and validation uncertainty. This check covers only the measured
amplitude and filter. The export is a timing draft, not a qualification
for increased drive or filter bypass.

**Recording and demo** retains the offline workflow for inspecting a
[rolling tour recording](./multi-fovea.md#visit-journal).

## Record a trace

1. In **Tracking - Multi**, set a fixed aim and a single-axis
   scan. Expose within one monotone sweep. Keep the LED in frame throughout.
2. Choose a stable PWM frequency that produces at least four separated spots
   in the exposure. For example, 300 Hz gives six pulses in 20 ms. Shorten
   the duty cycle to reduce blur and keep peaks below saturation.
3. Record and finish the FCAP. Open it in Mirror Dynamics. Select a visit,
   sweep and eye. The eye switch uses the same run, visit and trigger marker.
   The exposure list also offers unmatched mono views.
4. Set the PWM frequency, duty, image axis, direction and voltage axis. Adjust
   the threshold until each flash gives one centroid. Inspect the spots and
   plots together. Export the measurement as JSON.

## Time references

The reader matches each raw frame by stream, timestamp and sequence. It uses
the recorded strobe edges for the integration interval and the scheduled
trajectory epoch for the voltage knots. It requires a complete embedded
journal and skips exposures without a matching frame or usable strobe.
It reads raw mono and Bayer samples at recorded precision in a worker.

With free-running PWM, optical time starts at the first visible pulse.
Signed speed is the change in image coordinate divided by the pulse period,
plotted at the midpoint of each interval. This measures relative motion.

For effective delay, supply the first optical pulse center relative to
exposure opening, the static image coordinate at zero differential drive,
and signed pixels per volt for this axis and eye. The fit shifts the recorded
command to minimize squared position residuals. The search is bounded by available command history and half the exposure. Ambiguous or
poor fits yield no delay. An inferred delay includes the entire optical
response. This measurement alone cannot isolate a filter or mechanical cause.
