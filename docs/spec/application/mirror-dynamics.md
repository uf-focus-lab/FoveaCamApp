# Mirror Dynamics

**Calibration → Mirror Dynamics** opens in [live calibration](../../manual/workflows/calibrate-dynamics.md).
It measures each mirror axis's resonance, Q, gain and delay through the
motion planner. It writes one `Calibration::Mirror` record per mirror to
the controller.

## Rig

The session leases the three cameras and reads the records already on the
controller. It records the rig identity: controller serial, camera serials,
firmware and the drive profile the controller granted. Its motion lease
requests the baseline profile, and the run refuses to measure unless the
grant is baseline, checked after energizing and before every block. The
header shows the granted profile. The fit models the baseline filter, a
5th-order Bessel with its corner at 0.6 of the 120 Hz setting.

The motion lease starts from an identity calibration in volts
(`rawMotionCalibration`), so every target and record is in differential
drive volts. In auto alignment the wide camera finds the flashing LED. The
session aims both mirrors at it with `follow({volts})` and waits until the
planner reports each eye held within 0.01 V. Without auto alignment the
mirrors stay at neutral. Cleanup halts, steers to neutral, restores the
cameras and releases the lease on every path.

## Study

A study is a list of blocks: one axis at one drive frequency.
**Frequency response** covers 10–160 Hz in nine steps and **Quick** covers
10, 40 and 80 Hz. The drive amplitude is 0.05–4 V; the planner refuses a
list it cannot fly, and the session reports the refusal code.

Each block runs two visit lists on repeat until enough exposures arrive
or 20 s pass:

- **Flashes.** Eight visits per eye, each a ring of ratio 0: a sinusoid along
  the axis with staggered phase anchors. The exposure is one LED pulse wide,
  so each frame holds one centroid. The goal is 48 lit flashes per eye.
- **Rings.** One visit per eye exposing whole periods of the same sinusoid,
  at most four, within the camera's longest pulse. The goal is 3 frames.

Exposure records from the lease and camera frames meet in the shared
`ExposureJoin`. Only `Ok` records with a matched frame count. Each flash
carries its controller strobe edges and the commanded Bézier segments.

## Fit

Per block, a pulse clock is fit from lit and dark shutter intervals and
clipped pulses are rejected. A flash position p is regressed on the
commanded drive u and its rate u′/ω; projecting onto the lowest-frequency
image direction gives the complex response h in pixels per volt. A ring's
spread gives |h| from the lit-pixel covariance, √(2(σxx+σyy)) divided by
the amplitude; each tone takes the median over its rings.

Each axis is fit to the kernel's plant: the filter, a second-order resonance
(ζ = 0.5/Q) and a pure delay ≥ 0. The search is a zooming log grid over
100–1500 Hz and Q 0.5–100. At every cell, the delay and the complex gain are
solved by least squares. Flash and ring residuals each have their own
variance, floored at 0.5 % of the gain to absorb model error. Bounds are the
extent of cells within Δχ² = 9 of the best, widened by the finest grid step.
A bound that reaches the search edge marks the axis provisional.

## Records

The measured record takes its gain from the triple's steering calibration,
else from the stored record. It takes its voltage and slew limits from the
stored record, else from the protocol limits. When a record is already on
the controller, overlapping intervals narrow to their intersection and
disjoint ones keep the new measurement. The tilt, voltage and slew limits
stay as stored. A record with any interval wider than 20 % of its value
stays provisional; repeated runs refine it.

**Save records** exports the raw observations as
`fovea.mirror-dynamics/v2` JSON and sends `{kind: "mirror", role, camera,
record}` for each selected eye through `saveToController`. While the
drivers are on, the controller store defers the write and the button
shows **Queued**.

**Recording and demo** retains the offline workflow for inspecting a
[rolling tour recording](./multi-fovea.md#recording).

## Record a trace

1. In **Tracking - Multi**, set a fixed aim and a single-axis
   scan. Expose within one monotone sweep. Keep the LED in frame throughout.
2. Choose a stable PWM frequency that produces at least four separated spots
   in the exposure. For example, 300 Hz gives six pulses in 20 ms. Shorten
   the duty cycle to reduce blur and keep peaks below saturation.
3. Record and finish the FCAP. Open it in Mirror Dynamics. Select an exposure
   and eye. The eye switch uses the same exposure ID.
   The exposure list also offers unmatched mono views.
4. Set the PWM frequency, duty, image axis, direction and voltage axis. Adjust
   the threshold until each flash gives one centroid. Inspect the spots and
   plots together. Export the measurement as JSON.

## Time references

The reader takes the `motion/exposures` records with status `Ok` and a
matched frame sequence. It uses each record's strobe edges for the
integration interval and its Bézier segments for the command, sampled
every 50 µs relative to the strobe rise. It skips exposures without a
matching frame or usable strobe.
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
