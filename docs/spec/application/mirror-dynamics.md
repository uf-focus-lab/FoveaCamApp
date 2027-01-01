# Mirror Dynamics

**Calibration → Mirror Dynamics** opens in [live calibration](../../manual/workflows/calibrate-dynamics.md).
It measures each mirror axis's resonance, Q, gain and delay through the
motion planner, checks the result end to end, and writes one
`Calibration::Mirror` record per mirror to the controller.

## Rig

Of the [rig apps](../orchestration/orchestrator-runtime.md#rig-app) it fits the shape worst: it takes no
cameras from the kit, its `ready` says only that it is open, and the kit leaves its opening steps out for it.

The session leases the three cameras and reads the records already on the
controller. It records the rig identity: controller serial, camera serials,
firmware and the drive profile the controller granted. Its motion lease
requests the baseline profile, and the run refuses to measure unless the
grant is baseline, checked after energizing and before every exposure
batch. The header shows the granted profile. The fit models the baseline
filter, a 5th-order Bessel with its corner at 0.6 of the 120 Hz setting.

While no run holds the rig the session looks for it every 2 s, leasing nothing, and
publishes what is missing (`blocked`: `no_controller`, `no_cameras`). **Start** is off
until nothing is, and its title and the message line name what to connect; a simulated
run does not ask. The message stands in the free end of the top bar, in two lines where
one is too short, its whole text as its tooltip: the bar is as high without it.

The motion lease starts from an identity calibration in volts
(`identityCalibration`), so every target and record is in differential
drive volts. Cleanup halts, steers to neutral, restores the cameras and
releases the lease on every path: Stop, a failed step, closing the window and
Save (the run holds at Verify until then).

An output the operator switches off ends the run the same way (**Mirror output is off**), and so does a lost link (**The controller disconnected**).
Before a run the page bar shows **halted** while the output is off.
When the controller cuts the mirrors on its own (a lease timeout because the
host stalled, its watchdog, a restart or a driver fault) its output stays off
until an operator switches it back on. The step fails naming the cause
(**Controller cut the mirrors: host stalled**), and so does a Start while the
output is still off, before anything energizes. The session publishes the
reason (`cut`); the Start button gives way to **Re-arm**, which sends the
controller session's `enable` (the same operator path as the controller's own
switch: app-wide, unchanged), then Start runs again without restarting the
app. Re-arm is never automatic. The rig exposes the cut as a signal the
procedure and the wait for the operator both run under, so it ends at once
whatever the run is doing: holding, measuring, or waiting at a step. The step
in hand fails (Aim too, whose pass is live), a measured pass stands, the Aim
views it froze are dropped. ControllerLink's "Discarded n replies that no
request awaits" after a cut is benign: late replies to motion requests that
already expired at their deadline. The page shows the cut's cause the moment
`cut` is set, Retry disabled; Re-arm enables the controller, then tells the
session (`rearmed`), which clears `cut`; the rail then reads the last run's
states muted, and Aim keeps its last picture, muted. A Start waits up to 1.5 s for a just re-armed controller to
permit actuation.

While running the session publishes `threadLoad`: its own thread's CPU share
(`process.threadCpuUsage` deltas; event-loop utilization reads zero in
Electron's utility process) and each frame worker's event-loop utilization.
The sim rig's `ladderMisfit` option ripples one axis across the ladder's band
so its ladder fails; a procedure test runs that path to Verify and writes
the state the records component test renders. Each fovea's restore writes back what it found at lease time (trigger,
line, timing, exposure and gain with their auto modes, pixel format) and reads
it back; a mismatch fails the run naming the camera and features. The state
found at lease time is the camera's stored configuration, which the app applies
when it opens a camera. Opening a camera clears its trigger (the crash
backstop), so the registry remembers the FrameStart trigger source a camera
was armed on when it opened and re-arms it on the last release: a camera
found on Line3 is left on Line3 when the app lets it go.

The rig sits behind one interface (`rig.ts`): the hardware rig
(`hardware-rig.ts`) and a simulated rig (`sim-rig.ts`, **Simulated** in the
settings row). The simulator renders every frame through the same analysis. It is a
development-build setting; a simulated result is never saved (the session
refuses it) and its export name carries `-sim-`.
`settings.simFault` makes it fail one step the way a rig most often does;
the tests use it.

## Procedure

Live calibration is six gated steps. Each ends in one picture and a verdict
the session decides and carries in telemetry; the renderer only draws. The
next step stays locked until the current one passes. **Next** runs it,
**Retry** repeats the current step and a passed step's picture stays on the
step rail.

| Step | Picture | Pass rule |
| --- | --- | --- |
| Aim | Each measured fovea (and the wide view under auto alignment) with a tolerance ring at the centre, the detected spot, a line from the centre to it and, outside the ring, an arrowhead at the ring's edge toward the centre. Readouts: commanded pose (V), gain (dB), Δx, Δy px. | The spot sits inside the ring for 3 consecutive frames with no detector rejection or situation; under auto alignment the wide view isolated one flashing spot and the search aimed inside the aim limit. |
| Pattern | The recorded smear strip with a comb of ticks at the predicted pulse positions, matched dots in the ok colour. Readouts sweep Hz · commanded x centre ± amplitude V, Hz, duty, n/N. | At least 4 dots expected, frequency within 3 % of the setting, duty no more than 10 percentage points above it, every expected dot present, nothing clipped or saturated, the mirror moved, and a pulse clock fit. |
| Axes | A zoomed window on the rest spot in which the drive box fills about 60 %: rest, an arrow per drive axis to its stepped spot, the expected directions dashed and the full drive amplitude as a dashed box; any part of the window past the sensor edge is shaded red. Readouts px/V per axis, angle. | Both steps seen, each within 30° of the steering calibration's prediction (unchecked without one), axes 90 ± 30° apart and the box inside the frame by 3 % of the shorter side. |
| Scan | A grid of one zoomed trail per eye, axis and frequency, outlined pending, running, good or rejected; every cell of an eye shows the same window on the aim at the same scale, so a streak shrinks with frequency. All rows and columns fit the stage; the response plot fills alongside. | Every cell good. A rejected cell reruns alone. |
| Fit | Gain and phase over the measured range only: points and the fitted curve. Under them one f₀ strip: per eye and axis the resonance interval as a bar with a tick at the fit, the stored record's resonance as a hollow diamond and the highest measured frequency as a dashed line. Readouts f₀, Q, τ with intervals; a provisional mark. The tone grid and the strip stand at the left and the plots at the right, as at Scan, on the same axes. The strip and the table keep every row at 1100 × 720. | Every measured eye has both axes fitted and a record. |
| Verify | A zoomed window on the rings in which the largest fills about 65 %: the three rings with the new record, labelled by rate, and the same rings before it dashed. Readouts spread % before → after and a meter of both against the 5 % line. Over it, per axis, each parameter the flown record changes: stored → flown. | Ring radius spread across the rates ≤ 5 %. |

### Aim limit

**Aim limit** (default 20 V, at most the lane range the stream grants) bounds
every commanded position on either axis: aim candidates, refinements and
holds, and each visit's target plus its shape amplitude in every later step.
Both rigs refuse a hold or a visit list beyond it. A run uses the limit it
was started with: the settings fields commit every valid keystroke, a field
shows its run's value while locked, and the rig enforces the value from the
run's own settings. Aim poses only need to sit inside the limit; when the
pose leaves less than the drive amplitude on either axis the pose readout
and the reason line turn amber ("Near the aim limit") without failing.

### Spot detection

Each frame sets its own floor: the median of every third pixel plus 8 robust
sigmas (1.4826 × the median absolute deviation, at least one count). Spots
are 8-connected regions above the larger of that floor and **Threshold**
(% of full scale) with at least 4 pixels, so single hot pixels never count.
Dim means no spot passed but a region of at least 4 pixels rose above the
noise floor alone; with nothing above the floor the view reads no LED.

### Aim

Rejections name the detector's reason: no spot, dim, saturated, several
spots or touching the edge. The view carries the evidence: every candidate
for several spots, the faint region when dim, and the touched frame edge.
Spots within a tenth of the shorter image side of a brighter one are its
bloom or glare and merge into it, in the foveas and among the wide view's
flicker candidates (one merged wide candidate is the LED). Only a fovea spot
that persists counts: a spot must reappear within 4 px
of a spot in the previous frame, so sensor noise, which moves, never reads
as an LED. Only a rejection fails the step; a valid spot outside the ring is
still converging. A rejection or situation becomes a verdict after it holds
for three checks with no gain change settling; until then Aim stays active.
When the cameras disagree on one cause, one situation names it on every
tile: several LEDs when any camera sees more than one, and LED not flashing
when the wide flicker search finds nothing while a fovea sees a steady
spot. The wide tile reads the LED's position in its own pixels; its ✓ means
one flashing LED was isolated, not that anything is aligned. The wide tile
also outlines, dashed and in each measured eye's colour, the LED positions
whose aim pose (at infinity) keeps that eye inside the aim limit. The eye's
volts are close to linear in the wide pixel: from the pixel its mirror aims
at with zero volts (Newton steps on a 10 px finite-difference map), a 33 × 33
grid spanning ±1.2 × the limit in volts is mapped back to pixels, and the
ones in frame the steering maps accept are hulled, so a small limit still
gets its region and none means the eye reaches nothing in view; one or two
points are drawn as they are. Each outline is labelled
with its eye and the limit ("L ±5 V"), L at its top-left and R at its
bottom-right, and their dashes fall in each other's gaps, so coinciding
regions keep both colours and both labels; one smaller than 14 screen px is
drawn as a ring of that size around it, so a small limit never leaves a
speck. The eyes' regions need not overlap: with both selected the LED must sit in
both. The wide tile's caption lists every measured eye's need: the volts
(max |V| on either axis) of the pose its aim uses ("L 27.1 V ▲ · R 14.5 V").
An aimed eye's need is its own refined pose; an eye left unaimed takes its
pose at the distance an aimed eye places the LED (the working distance
whose pose lies nearest the aimed eye's refined pose, on a 100-step
grid); with no eye aimed the need is the span over the searched distances
("L 16.8–27.1 V"). ▲ marks exactly the eyes the search left unaimed past the
limit, the same ones the footer names. It is drawn from the moment Aim
starts, before the wide search's first verdict.

With **Auto gain** (default on) Aim chooses each fovea's gain, starting from
**Gain**: saturated −6 dB, dim +6 dB, a spot peak under 20 % of full scale
+4 dB, over 85 % −3 dB, at most one change per 250 ms, within the camera's
range and at most 6 dB above the gain Aim started with; no LED leaves it
alone. Once Aim reads passed the gain holds: a change would restart the
stability count the pass rests on. The gain search runs at neutral before
anything moves and keeps running while the view is live. The gain Aim ends
with is the one the triggered steps arm.
The ring radius is 5 % of the shorter image side under auto alignment and
30 % by hand. In auto alignment the wide camera finds the flashing LED. A
fovea that sees the LED at neutral stays there; the session steps the other
mirrors through poses along the wide ray (11 working distances) that lie
inside the aim limit for that eye, nearest to neutral first, one sample
each, until each fovea sees the LED; an eye flies its side of a pose only
while that side lies inside the limit, so one eye's refusal never stops
the other's search. Each eye that sees the LED is then refined from its own
image. An eye that never sees it, or whose refinement leaves the limit,
returns to neutral and fails the search, naming which; the eyes that can
reach stay aimed, held at their refined pose. Beyond the limit the footer
names each unaimed eye and the volts its aim pose needs ("L needs 27.1 V"),
the caption's value: the pose its aim would use at the LED's distance, so
parallax counts and neither the limit nor where the search stopped
changes it. An eye the run does not measure never refuses a pose: with only R
selected, a pose L cannot reach is still flown for R. The wide stage has its own
verdicts on the wide tile: no LED, several flashing spots (each marked) or
a flickering scene; the measured contrast is in the tile's tooltip. Every
pose of the search runs the gain search before it is judged. Auto alignment needs the wide
camera's intrinsic calibration and the L/R extrinsic calibration (steering
maps and fovea homographies); without them Start fails and says so. Without auto
alignment the mirrors stay at neutral and the operator moves the LED.

A steer follows the target in volts and has arrived once both the command and
the planner's modelled mirror pose sit within 0.01 V of it for 40 ms (about
five decay times of the resonance). A live follow never reports `held`. A
steer that has not arrived in 1.5 s fails naming the eye, the target and the
command and mirror poses. The fovea views stay live while the rig searches
and steers. The view
stays live until **Next**; **Retry** aligns again. **Next** is accepted only
while Aim reads passed and then stays pending: a frame that drops the pass
afterwards delays the advance to the next passing check, it never discards
it.

### Pattern

The foveas switch to triggered exposures. Per eye the session flies, on
repeat:

- first, held exposures of 1.1 PWM periods at x offsets of −1, −½, 0, ½ and
  1 times the probe reach, swept up then down (the reach is the drive
  amplitude, less where the aim limit leaves less room), and 96 held
  half-period flashes for the pulse clock. A line fit of spot against
  offset gives the image scale k (px/V) and its standard error, shown as
  the probe's ± in the sweep tooltip; offsets whose spot left the frame
  narrow the reach to the symmetric span still seen. The end spots give the
  static dot length (4 σ along the sweep). Pattern runs on the identity
  calibration with no mirror record, so the probe and smear read the raw,
  uncompensated drive. A clock that does not lock flies up to two more
  batches of clock flashes before it reads no pulse clock;
- then one smear: an x sinusoid whose rising zero crossing is exposed,
  pinned to that phase by a code boundary, for exactly the requested dots'
  LED periods plus both edge guards (duty/200 + 0.1 periods each; 5.21
  periods for 5 dots at 1 % duty, at the measured pulse clock): inside the
  guards it then holds exactly that many whole pulses whatever their phase
  (run 19's 4.93 periods read 4 or 5). The window still closes 0.86 rad
  past the crossing and opens the guards' length before −0.86 rad, where
  the pitch keeps over nine tenths of its design, so the swing that follows
  keeps its timing; and right
  after it, on the same sinusoid, a swing exposure of up to 4 whole periods.
  The sweep rate is moved (by at most a few %) so one period holds a whole
  number (at least 5) of LED periods: a swing of any whole number of periods
  then lays every pulse on one of that number of fixed phases. The first swing of each eye follows the probe's hold and may still
  ring, so it is not used. The swing is levelled on its own, the smear
  keeping the flash gain: a clipped swing drops 12 dB, one whose brightest
  pixel passes 60 % of full scale drops to 40 %; at the least gain it halves
  its periods (4, 2, 1). Over six rounds a swing still too bright is not
  used, and its reason is stated. Near full well a sensor compresses the
  bright turning points that weigh most in the spread, and a swing that only
  just avoids clipping reads small.

Spreads of the swing and the still dot are measured the same way
(`bandSpread`): a box around the light, 60 px past the reach along the
sweep and 40 px across, its background and noise from the median and MAD
of an 8 px strip outside it. Pixels 4 noise units over background, grown by
20 px, are the support; the moments sum only those, so a dim PSF wing is
kept and far noise is not. A pixel over 8 noise units and 4× its brightest
neighbour is a hot pixel and dropped. The still dot is the median of the
probe's spots, its inner steps included, that lie wholly inside the frame.

Every triggered frame is copied out of the camera ring as it is collected
and held, with its analysis, until its exposure record joins it (records
lag 5–24 frames on the rig; the ring holds 12): every measurement a step
takes from an exposure's pixels reads that held copy, never the ring again.
A frame whose record never comes is dropped after the join's 1 s hold, and
at most 48 are held per eye.

The swing's amplitude is read from its pulses' places. With n LED pulses
per sweep period every pulse lies at c + A sin(φ + 2πk/n) along the probe
direction; the light summed across the line (±40 px) gives a profile, and
A, c, φ and a dot width are fitted to it by least squares on n equal
Gaussian dots, their height solved exactly. Only the dots' places decide A,
so neither the halo, the background, the Bayer pattern nor the sensor's
response biases it. On the run-9 rig swings this read held the dot pitch to
+0.21 % ± 0.23 % (L, 18 attempts) and +0.06 % ± 0.35 % (R, 11) of the pulse
clock, where the spread read gave +0.68 % ± 0.72 % and −0.35 % ± 0.55 %;
the spread had tracked the dots/swing ratio (r −0.97), the pulse read is
stable to 0.05 % between frames of one attempt. The fitted image amplitude
is carried to the smear by the ratio of the reported path's sinusoid
amplitudes over the smear and over the swing. When the fit's misfit is more
than 0.2 of the profile the pulses are off the grid (an LED off its
setting), and the spread read stands: amplitude = √((σ²_swing − σ²_still) /
var_path) × A_path, where var_path is the time-uniform variance of the path
between the strobe edges and A_path the path's sinusoid amplitude fitted
over the smear; without a path √(2 Δσ²). The sweep tooltip names which read
was used and, for the spread, the misfit.
Each eye's sweep tooltip states the check (`swingCheck`): amplitude,
periods exposed, the swing's peak (% of full scale), the path share
(var_path over A_path²/2, 1 for whole periods) and the dots' own amplitude
over the swing's — the dots fitted with the locked clock's period (offset,
amplitude and phase), 1 when the swing reads true — or, without a swing,
why.

**Brightness window.** From the probe spots' median peak at the Aim gain,
Pattern states the LED duties this pulse brightness supports at the set
PWM (duty tooltip): above the least, one pulse reaches 5 % of full scale at
the camera's highest gain, so the clock can lock; below the most, the
slowest ring's turning point, where the pulses within one dot σ of the apex
pile up (half their peaks summed), stays under full scale at the least gain.
A set duty above the window fails Pattern as **LED too bright for slow
rings**; with no clock and a duty below it, **LED too dim for the pulse
clock**. Both fail before Scan flies anything; too dim only when the clock does not
lock. The window is stated in brightness terms (the slow ring's turning
point against full scale at the least gain, one pulse against 5 % at the
highest) and in duties, both to two significant digits: it scales the
measured pulse by the set duty, so an LED whose pattern table cannot emit
the set duty (a 1 % row resolution emits 0.1 % as a whole row) reads the
light it actually emits. A duty that measures only as a bound shows ≤ N %,
muted, with ✓ when that bound already rules out long dots — never the set
value.

The smear's swing may be centred off the aim, toward the middle of the
range, just far enough for the whole swing to fit the aim limit less the
planner's overshoot margin (0.02 V + 1 % of the swing), as long as
the exposed window stays in frame (frame edge less two dot lengths along
the probe direction). A bar under each strip draws x from −1.1 to +1.1
times the limit: limit marks, the aim, the in-frame band, the swing, and the
swing the dots need (dashed, red when no swing fits).

The smear is solved, not set by **Drive**. At the crossing the dot pitch is
2π f A k / f_pwm for a sweep rate f and mirror amplitude A; it must stay at
least 2.5 static dot lengths at the window edges. A is the smallest that
shows 5 dots, within the room the aim limit leaves; f follows from the
pitch, with the baseline filter's gain folded in. Fewer than 4 dots inside
the aim limit, or a peak rate above the lane's slew, make the dots
unresolvable: the verdict names the travel or the speed and, for speed, a PWM
that would part them. A planner refusal of the smear reads as speed.

With a measured swing, each dot's place along the probe direction gives its
phase on that swing, arcsin((p − centre)/amplitude), and so the time the LED
fired, with no image scale or plant model involved. The smear's period is
the regression of those times on pulse index: the dot pitch. Only spots
within four static dot widths (at least 4 px) across the line between the
static ends count: a stray off the line still projects onto it and, timed,
bends the regression (rig FR4 L: five good dots on the comb and one stray at
the frame's top read 1060 Hz). Without a
measured swing there is no pitch: the reported mirror path (on a lane
without records, the nominal mirror's response, a few % off a real mirror)
only places the dots against the comb. The frequency is the pulse clock's
alone, never the pitch; without a clock the verdict is no pulse clock. An
eye without a measured pitch never passes: its verdict is **Dot pitch not
measured**, with the swing's reason, and its pitch readout shows ⋯ Δ —
in red. Each eye's header carries both errors against the set PWM: ◔ Δ
the pulse clock's, ⋯ Δ the dot pitch's, each red past tolerance. A duty
bound without ✓ says in its tooltip why: the bound exceeds the set duty
plus the tolerance, so it can neither rule out long dots nor show them. A
bound reads beside the set duty, **≤ 9.9% / 1**, so the operator sees how
loose it is (see Open questions). The
pitch and the clock must each sit within 3 % of the setting. The sweep gain
actually reached (tooltip) is the measured swing over the probe scale and
commanded amplitude, else the smear's reading against a locked clock. The
comb keeps the configured period with its phase fitted to the dots; a dot
within a quarter pitch of a tick matches. Every timed dot can hit a tick,
also one past the shutter guard, so a percent of timing scale that moves an
edge dot over the guard never reads as missing dots; missing dots means a
tick inside the guards that no dot hits. Dot length is the extra second
moment along the sweep over the static blur, √(12 Δσ²), and duty is that
length over the local pitch. An excess within three of its noise (the
scatter of the dots' and the two static ends' moments) is no length: the
duty then reads as a bound, ≤ N %. Dots and ticks within 0.1 period of a shutter
edge are not counted. Failures are distinct: mirror did not move (the dots span less than a
quarter of the intended travel), off comb (frequency), long dots (duty), not
flashing (one region longer than three pitches), missing dots, clipped,
saturated, unresolvable, no pulse clock, LED too bright for slow rings
and LED too dim for the pulse clock.

The pulse clock is fitted from the lit and dark half-period flashes as in a
scan block. Only light within a tenth of the frame's shorter side of where
Aim last saw the LED counts as lit: a dim blob elsewhere in a dark frame
(the rig shows such blobs at 3–10 % of full scale) is not a pulse. A
flash whose window cuts a pulse leaves a spot either side
of the threshold and does not count
for or against a clock. Its frequency becomes the one the scan uses; when
it does not lock, the clock readout's tooltip names why.

### Axes

Every triggered exposure (Pattern, Axes, Scan, Verify) waits at least three
delays of the baseline filter after the command arrives (about 16 ms), so a
held or shaped exposure sees the mirror at rest on its path.

Held exposures at rest, at +½ amplitude on x and at +½ amplitude on y, three
each; the median spot of each gives the steps. The dashed box is rest ±
amplitude × the px/V vector of each axis. When it leaves the frame the
picture states the largest amplitude that fits, rounded down to 0.05 V.

### Scan

A study is a list of blocks: one axis at one drive frequency.
**Frequency response** covers 10–160 Hz in nine steps and **Quick** covers
10, 40 and 80 Hz. The drive amplitude is 0.05–4 V; the planner refuses a
list it cannot fly, and the step fails with the refusal code.

Each block runs two visit lists on repeat until enough exposures arrive
or 20 s pass:

- **Flashes.** Eight visits per eye, each a ring of ratio 0: a sinusoid along
  the axis with staggered phase anchors. The exposure is one LED pulse wide,
  so each frame holds one centroid. The goal is 48 lit flashes per eye.
  The same list holds the aim for one LED period, which holds exactly one
  pulse: the still dot, at the flashes' gain, 3 frames per eye.
- **Rings.** One visit per eye exposing whole periods of the same sinusoid,
  at most four, within the camera's longest pulse. The goal is 3 frames.
  Rings stack many pulses, so they fly at their own gain: the flash gain
  less 20 log₁₀ of 0.15 × the pulse count, then levelled over up to five
  rounds. A ring with any measurement window over 3 px at full scale is
  saturated and never measured: the gain drops 9 dB, and at the camera's
  least gain the exposure halves (fewer whole periods). Once one period
  still clips at the least gain, the period splits into 2, 4 or 8 arcs,
  each exposure pinned by a code boundary to its own phase of the period;
  the arcs' light-weighted pixel sums add up to one whole-period ring. The
  arc length that left a ring unclipped carries to the next rate. A ring
  whose peak
  stays under 30 % of the range above background raises the gain toward
  60 %, 6 dB a round, 12 dB when too dim to measure at all. The flashes'
  gain returns for the next block.

The still dot is one per eye at a pose: a block whose own still-dot frames
are lost (overwritten at high rates) borrows another block's, so its flash
phase ends on flashes alone. Once the flashes are in, the block's trail
amplitude (from its own flashes, |h| × drive) is set against the still dot;
a ring clearly below the resolve ratio (under half of it, see Fit) would be
unreadable, so the cell is marked flashes-only and flies no rings — it can
never fail for too few rings. A borderline one flies its rings and its ring
decides.

A block short of its goal when time runs out rejects its cell with the most
common frame rejection: clipped, saturated, too few flashes or too few rings.
A rejected cell has a dashed outline, a flashes-only cell a dotted one, so
the state reads without colour; its reason is a short word under the cell
(Clipped, Saturated, Flashes, Rings).
A cell whose rings still clip after levelling reads saturated and shows its
clipped exposures, full-scale pixels in red; a good cell's picture comes
from measured (unsaturated) rings only. A tone whose trail is too short
against the still dot (see Fit) reads "flashes" on its cell, not a failure.
The next block still runs. Exposure records from the lease and camera frames
meet in the shared `ExposureJoin`. Only `Ok` records with a matched frame
count. Each flash carries its controller strobe edges and the commanded
Bézier segments. The thumbnail is the brightest value per pixel over the
cell's measured rings; a flashes-only cell shows its flashes instead. A Fit
issue that names a block ("40 Hz Y · …") marks its cells with a warning
glyph, one that names an eye and axis marks the row label with !, each
with the issue in its tooltip.

### Resonance ladder

**Frequency response** ends Scan with a resonance ladder per measured eye
and axis, x then y, both eyes flown together. The blocks below 160 Hz see
the resonance only through its low-frequency tail; the ladder measures it
where it is.

- **Drive.** The baseline profile, identity calibration (no mirror records:
  the command is uncompensated) and a single-axis sinusoid (ring, ratio 0)
  about the aim.
- **Amplitude.** 0.9 of the planner's acceleration cap at the tone,
  6.4 V/ms² / (2πf)² (the controller's 8 V/ms² less its fit margin: the rig
  took 1.4 V and refused 1.6 V at 328 Hz), at most 2 V, and at most what the
  aim limit leaves around the aim less 0.02 V, so neither the aim limit nor
  the command gauge is passed. About 1.36 V at 328 Hz; the 2 V cap binds
  below about 265 Hz. A tone with less than 0.05 V of room is not flown. A
  list the planner refuses flies once more at 0.8 of the amplitude, then the
  tone is marked refused (✕) and the ladder goes on.
- **Tones.** 200–340 Hz in 10 Hz steps, then 2 Hz steps ±15 Hz about each
  eye's coarse peak: f₀ of a smooth resonance fit to at least five steady
  coarse tones, when it falls inside their span (never the largest sample,
  which one bad read moves). Without one the axis fails with **No resonance
  in the coarse tones**. Each tone flies five
  read exposures after a 250 ms ring-up (five decay times of a Q 50 mirror
  near 300 Hz).
- **Exposure.** A whole number of LED periods at the locked pulse clock:
  20 pulses (20 ms at 1 kHz), down to 6 when the still dot clips at the
  least gain. The gain starts at the flash gain less 20 log₁₀ 20 dB and is
  levelled on the still dot: down 6 dB while it passes 90 % of full scale,
  then fewer pulses; up 6 dB below 15 %. The still dot is five exposures of
  the same length and gain at the aim.
- **Amplitude read.** The streak's profile along the axis's image
  direction (from Axes), summed ±20 px across it above the frame's median,
  is fitted with the pulses' places: pulse k sits at c + u sin(sk) +
  v cos(sk), s = 2π f / f_clock, each pulse the still dot's profile over the
  pulse count, shifted with Catmull–Rom interpolation (a linear blend keeps
  only a shift's first moment and loses the amplitude below a pixel).
  Brightness and background are solved exactly, with the still dot's light
  a placement leaves outside the profile window counted against it (else a
  swing parked mostly outside the window fits for free). c, u, v by one
  Levenberg–Marquardt run seeded from the tone's earlier frames, else the
  previous steady tone scaled by the stored (or nominal) resonance shape,
  else the model's prediction, over three amplitudes and twelve phases
  (offset from the symmetric saddles). A misfit over 5 % of the profile, or
  over twice the seed's own, or a read at a bound falls back to the blind
  search: a 12 × 12 phase × amplitude grid, LM from its best ten, hops out of
  side minima. Amplitude = √(u² + v²), bounded by 0.98 of the physics bound
  (the tone's swing at Q 60 through the filter, at most the window) and
  0.25 px. A read at either bound is no read. A tone needs three valid
  frames whose robust spread stays under 20 % of their median plus 0.1 px:
  else it flies once more, then stays out marked pinned (no valid frames or
  zero scatter) or unsteady. Its amplitude is the median, its error
  1.48 MAD / √n. The profile takes the colour filter out first: each 2 × 2
  site's background (the frame's median moved by that site's median) and its
  gain over the dot's light (1 on a mono sensor). A seeded read also starts
  from the profile's own broadening over the dot's (√(2 Δvariance)) when
  that differs from the seed by more than 15 %, keeping the better fit: a
  neighbour's read that locked on a side minimum never decides alone.
- **Threads.** Every per-frame image computation of the module (spot
  analysis, spreads, profiles, streak fits, full-scale counts, evidence
  images) runs on two frame worker threads (L and the wide view on one, R on
  the other); frames reach them in shared memory, released once read. The
  session's loop only plans, publishes and decides: no stall over 50 ms
  through a whole Response run on the simulated rig (test).
- **Aliasing.** Only the pulses' relative phases enter, and they follow from
  the clock alone: the absolute phase is free. At 1 kHz PWM a tone at
  333.3 Hz puts every pulse on three phases, 250 Hz on four; both read
  exactly (sim: within 1 % noiseless, ≤ 6 % at 1 px and ≤ 3.5 % from 3 px
  with noise, per frame). A tone whose pulse step has |sin s| < 0.3 (its
  pulses on one or two phases: near f_clock/2 multiples) is not read and is
  marked aliased; at 1 kHz none of 200–345 Hz is. No Pattern gate is needed
  at 1 kHz; PWM rates whose multiples of a half fall inside the ladder lose
  those tones only.
- **Fit.** |H| = amplitude / command, px/V, fitted to
  G · Bessel5(0.6 × 120 Hz) · 1/|1 − (f/f₀)² + j f/(f₀Q)| over the tones of at
  least 1 px (smaller ones show hollow, unfitted). Weights are each tone's
  frame scatter and its resolution on the dot added in quadrature, floored at
  3 % of its value. The resolution term is ε w² / A, w the still dot's rms
  width within 25 px, ε = 0.022 (the 24 rig ladders of runs 13 and 15
  pool to χ²/dof 1 at that value; fixture test): a streak is read through the broadening
  A²/2 it adds to w², so an error ε in the dot's variance model weighs on
  streaks shorter than the dot. Run 13's R X tones read 2.2 px where 2.5–4 px
  was due (w 6.8 px) with frame scatter of a few %: χ²/dof 30–43, a failed
  ladder at the right f₀. With the resolution term all twelve s22 ladders
  give χ²/dof ≈ 1 and R X 328.2–328.8 (fixture test). A coarse grid start (0.5 Hz ×
  24 log Q), then LM in (f₀, ln Q) with G solved exactly: f₀ and Q are
  continuous. Intervals per axis from the profile likelihood: the f₀ (Q) at
  which the best χ² over the other parameter rises by 4 × the reduced χ²
  (≥ 1), floored at ±0.1 % of f₀ and ±3 % of Q. A Q interval on 3 or 150
  marks the Q readout amber with ⇥ (search edge). G is the Axes px/V through
  the filter. The ladder fails (glyph red, readouts struck through) when
  χ²/dof passes 25 (no resonance fits the tones) or when the fine tones do
  not lie on both sides of f₀; a failed ladder never refines, and Fit leaves
  that axis unfitted. The panel's outline turns red and its caption names
  the measure (χ²/dof 32).

A failed axis keeps its stored record: the comparison reads **failed**, the
records row shows **kept · ladder failed** (a link to the ladder panel), the
Measured cells of that axis only are struck, Verify flies and Save writes
the stored axis. An eye with nothing stored on a failed axis has no record;
the issue says so and only that eye is blocked. Fit fails only when no eye
has a record. The rail names ladder failures first.

On the rig (run 9 probe, 10 kHz LED) the same model gave R x 328.4 / Q 31.1,
R y 326.8 / 29.6, L x 316.4 / 31.8, L y 316.4 / 30.3, three ladders agreeing
within 0.2 Hz; the realistic uncertainty is ±0.3 Hz and ±1 in Q. The sim
plant (L x 320 / 29, y 318 / 28) is recovered within 0.2 % and 5 % at 1 kHz
PWM.

The ladder's picture, under the Scan grid, is a 2 × 2 grid (rows eyes,
columns axes) sharing both axes: 195–360 Hz, labelled on the bottom row, and
|H| in px/V to 1.15 × the highest fitted peak (the steady tones' highest
without a fit), labelled on the left column. All four panels show at
1100 × 720 without scrolling. Each read tone is a dot with its error bar
(fine tones hollow-ringed; faint, pinned and unsteady ones hollow grey); a
read above the scale is an amber ▲ at its top; refused tones ✕ and aliased
or lost ones a grey tick on the axis; the fitted curve, the f₀ interval as a
band with a line at f₀, the stored f₀ dashed. Beside each plot three streak
thumbnails stack, each stretched to its own range and captioned lo / pk / hi
with its tone: the lowest tone, the steady tone nearest the peak (the
coarse fit's, then the final f₀), the highest coarse tone. The caption
reads f₀ · Q · ◇ stored f₀; its glyph is red with the issue when the ladder
failed, amber when an interval touches an edge.

### Fit

When the ladder fitted an axis, its f₀ and Q (with their intervals) are the
axis's; the blocks give the gain and the delay with the resonance held
there. The delay τ is a phase measurement: only the flashes carry phase (the
ladder reads magnitudes, the pulses' absolute phase is free), so τ comes from
the flash tones' lag after the filter and the ladder's resonance. Its
interval spans the delays fitted at the corners of the ladder's f₀ and Q
intervals, widened by twice the flash phase scatter over √Σω² and by 15 µs of
exposure timing the trusted timestamps cannot vouch for (strobe latency,
join tolerance); a delay that fits below 0 is held at 0: not measured. With
ladder intervals of ±0.1–0.3 %, consistent, refines and conflicts are
meaningful against a stored f₀; Quick has no ladder and keeps its
cannot-confirm verdicts.

Per block, a pulse clock is fit from lit and dark shutter intervals and
clipped pulses are rejected. A flash counts only the spots inside the
eye's trail window (the window rings are read in: the still dot ± twice
the drive's reach plus 40 px); a blob outside it is neither lit nor a
second region. On the run-10 rig, L's dark flashes held dim blobs far from
the LED; counted as lit they broke the block clocks ("Pulse clock disagrees
with observed illumination"). A Fit that fails (any measured eye without a
record) compares nothing: no verdicts, no Keep | Replace, nothing to save,
and its table strikes every fitted value through in red, the failure in
each tooltip. In the Fit table a value on the edge of its search range
(f₀ 100–1500 Hz, Q 0.5–100) is amber with ⇥; a delay on its zero bound
(≤ 1 µs) reads — (not measured), the fitted value in the tooltip. A flash position p is regressed on the
commanded drive u and its rate u′/ω; projecting onto the lowest-frequency
image direction gives the complex response h in pixels per volt. A ring's
spread gives |h| from the lit-pixel covariance above the one-pulse still
dot: √(2(σ²along − σ²still,along)) divided by the amplitude, both variances
taken along the trail's direction so the dot's width across the trail
cancels; each tone takes the
median over its rings. Ring and rest spreads are taken inside a window around
the aim and above that window's own background: the median of its border,
lit where the brighter of 6 robust sigmas of the border or **Threshold** of
the range above it is passed, each pixel weighted by its level above the
background. Every pixel within 3 px of a lit one counts with its level above
the background, so a dot's tails weigh the same whether it stands alone or
overlaps others (thresholding alone over-weights a trail's turning points,
where dots pile up). Every measurement window counts its full-scale pixels;
more than 3 rejects the frame as saturated. A ring whose along-trail
variance above the still dot's is less than the still dot's own cannot be
read (fast rates, trails of a few px): the tone keeps its flashes and drops
its ring.

Each axis is fit to the kernel's plant: the filter, a second-order resonance
(ζ = 0.5/Q) and a pure delay ≥ 0. The search is a zooming log grid over
100–1500 Hz and Q 0.5–100. At every cell, the delay and the complex gain are
solved by least squares. Flash and ring residuals each have their own
variance, floored at 0.5 % of the gain to absorb model error. Bounds are the
extent of cells within Δχ² = 9 of the best, widened by the finest grid step.
A bound that reaches the search edge marks the axis provisional, and so do
rings and flashes that disagree on the gain by more than 5 % (the fit's issue
names the ratio).

### Verify

The planner takes the records Save would leave on the controller under the
current answers, for this lease only: per axis, the measured one when Save
writes it (nothing stored, refines, a conflict answered Replace or not yet
answered) and the stored one otherwise, so a study with no evidence on an axis verifies the stored
record that stays
(`MotionLease.setCalibration` with `mirror: { records: [L, R] }`; the
identity eye models stay). An eye measured alone pairs its record with the
other eye's stored record, else its own. The session drives a circle of the
drive amplitude at three rates: the lowest of 10, 20 and 30 Hz whose period
fits the camera's longest pulse, 40 Hz, and the first of 80, 60 and 45 Hz the
planner accepts. Each rate takes two ring exposures, levelled as Scan's rings are; the still
dot is two one-pulse exposures at the aim at the flashes' gain, taken once.
The median ring covariance less the still dot's gives the radius
√(σxx+σyy). With a record the plant inverse raises the command by
1/|H(f)|, and the planner's transfer into the drive overshoots that by up to
a quarter of the compensated swing: a rate whose aim + compensated swing +
margin (0.02 V + 25 % of the swing) would pass the aim limit is refused
before it flies (**No room under the aim limit at f Hz** with the numbers), and any exposure whose commanded Bézier control points
report a position past the limit fails the step.
Every program the session runs (Pattern's smear, Scan, Verify) also reads
the planner's reported command peak (`commandPeakVolts`, the largest
|command| per axis of the lane's accepted program, from
`MotionLease.commandPeaks`) while it flies; past the aim limit the step
fails naming the eye and the peak. The header gauge shows the step's peak
against the limit on steps that send programs, red only past the limit. The same rates then run with the controller's stored
records, or without a mirror model when none are stored, for the dashed
"before" rings. The identity calibration returns afterwards.

Verify publishes the records it flew (`flown`) and the picture lists, per
eye and axis, each parameter that differs from the stored record as stored →
flown (= when the axis flies as stored). After Verify the run holds the rig
at the aim: Retry flies Verify again. An answer changed after Verify passed
sends Verify back to pending (**Choices changed after Verify · Retry flies
them**); changing it back restores the pass.

The spread is (max − min)/mean of the three radii. The 5 % limit sits above
the ring metric's repeatability, about 1 %, and well below the uncompensated
loss: the baseline filter alone shrinks an 80 Hz ring by about a third.

## Records

The footer lists f₀ per axis, or every field: it opens to every field in a
window at least 700 px high, until the operator says otherwise. In a low window
the step's pictures give way first, down to a stage 240 px high; then the full
table scrolls inside itself. A picture's caption keeps one line: the pass or
fail mark, the numbers, and a spread meter at least 80 px wide.

The measured record takes its gain from the triple's steering calibration,
else from the stored record. It takes its voltage and slew limits from the
stored record, else from the protocol limits.

Each axis's measured f₀ interval is set against the stored record's f₀
(`records.ts`), never blended with it:

| Verdict | When | Save |
| --- | --- | --- |
| None | nothing stored | writes the fit |
| No evidence | the interval reaches the f₀ search edge (100 or 1500 Hz) or past 4× the highest tone the study measured on that axis (Quick's 80 Hz: past 320 Hz) | keeps the stored axis; never a conflict |
| Cannot confirm | the interval holds the stored f₀ but its half-width is over 2 % of f₀ (the planner's tolerance) | keeps the stored axis |
| Consistent | the interval holds the stored f₀ within ±2 % and is no narrower than the stored one | keeps the stored axis |
| Refines | the interval holds the stored f₀ within ±2 % and is narrower than the stored one | writes the axis's measured parameters |
| Conflicts | the stored f₀ lies outside the interval | the operator chooses Keep or Replace per axis; Save stays locked until every conflict is answered |

Each parameter of a measured axis is a measurement or not (`paramGaps`):
f₀ is not when its interval reaches the search edge or past the band; Q
when its interval reaches 0.5 or 100; delay when it sits at its zero bound;
gain when it has no interval. The gain is the steering map's chord across
the aim limit; its interval the map's local slopes (±0.5 V) along it, so the
value sits inside, not on, the interval of a curved map. A written axis (refines, replace,
nothing stored) takes only the parameters that are measurements, each other
one as stored, and the stored tilt limit; a kept axis stays as stored.
With nothing stored, f₀ and Q that are not measurements take the nominal
mirror (317 Hz, Q 13), and the record is provisional. Voltage and slew
limits stay as stored. An eye where nothing changes is not written.

Consistent and refines read ✓; cannot confirm reads ? and no evidence a
hatched mark, both neutral, never ✓; no evidence also hatches its bar. A
conflict is a decision, not a failure: it reads in the decide colour with ⇄
(the `decide` status, `--decide`) until answered, and then shows the answer,
◇ kept or → replaced; red is for a failed ladder only. An unanswered conflict
never reads ✓, even after Verify. Save carries its blocker: ⇄ and the count
of open choices, else a lock until Verify passes. In the table a measured value that is not a measurement
is amber with its reason in the tooltip; in Saved as a parameter kept from
the stored record (or the nominal mirror) is muted and dotted-underlined,
its tooltip naming why. Keep | Replace appears on conflict rows only; other
rows keep its width empty. A conflict whose own interval is wider than
±2 % contradicts the stored f₀ without pinning a better one: the row shows
the interval's ±N % in amber beside Keep | Replace, its tooltip and the
Replace confirmation name it. The answers live in the session (`choose`):
a choice holds until a new fit; Verify of the same fit keeps it. Provisional (an interval wider than 20 % of its
value) only marks an axis with nothing stored.

When every interval is within ±10 % (Frequency response), the f₀ strip
spans the stored values and intervals padded by max(3 half-widths, 3 %),
and shades each fit's interval: the verdict's own test, so a conflict is a
stored ◇ visibly outside the shading. While a conflict is open a violet
line joins the fit tick to ◇ (gone once answered), and the glyph column
reads the gap, **⇄ −3.0** (Hz; the tooltip gives % and the interval); the
Fit table carries the same token after f₀. The rail's Fit step reads
**⇄n**, underlined violet, while n conflicts wait for Keep or Replace in a
run; once a run ended nothing asks: Keep | Replace lose their outline, the
rail and the footer drop ⇄. Otherwise (Quick) it
spans 0 to twice the larger of the stored resonances and the nominal 317 Hz.
An interval past the span ends in an open chevron, its true bounds in the
tooltip; the highest-measured line shows only inside the span.

After a write the session reads the controller's records back: the table
then shows Before (what the save replaced), Measured and Controller (read
back), with every changed value bold, its old value in the tooltip, and each
axis's verdict beside it. Before a save, Saved as shows what a save writes
under the current choices, with each axis's verdict and, for a conflict,
Keep and Replace.

Once Verify passes each axis's mark reads ✓: Verify flew the record and
settled it; the fit's own verdict stays in the tooltip ("Verified on the
rig · fit: cannot confirm · …").

### The primary slot {#primary-slot}

The slot at the left of the step rail always holds the one action that moves
the procedure on (`primaryAction` in `primary-slot.ts`): **Start**; **Next**
while a step works or stands passed; **Retry** once a step failed or Verify flew
other choices, except while a choice is open, which comes first; **Save** or
**✓ Done** at Verify; **Re-arm** after a cut. It is one button in one place:
only its word, icon and state change. Retry has its own place at the right for a passed
step, empty while the slot holds it.

There is one Save. In a run it is the primary slot at Verify: it unlocks
when Verify passes and the current answers leave exactly the records Verify
flew (the session refuses any other set), and until then carries what blocks
it, ⇄n violet or the lock, which the footer repeats as a borderless chip.
When nothing is left to write at Verify the primary slot reads **✓ Done**
and releases the rig; Stop stays the danger escape. A run that ended with a
verified set keeps its Save in the primary slot; Start (or Re-arm) moves to
the place of Retry until it is written. Keep | Replace answer only in a
run: once it ended they show the answers, read-only. Save ends the run
first, so the write is not queued behind live drivers. When an eye's rings
spread wider with the new records than with the stored ones by more than
max(0.5, 2 σ) points, Save turns amber with ⚠, the spreads and their
difference ± σ in its tooltip, and still writes. Verify flies each rate
with both record sets in turn (new first on the first and third rate, stored
first on the second), the same six exposures each, so drift and pass order
move both alike. Both passes of a rate fly at one ring level (gain, exposure,
arcs): a ring's measured radius follows its brightness (run 18 FR2: the
stored 40 Hz pass flew dim at 0 dB, peak 0.19, and read 14.74 px; levelling
then raised the new pass to 6 dB, peak 0.32, which read 15.02 px — a 1.6 pp
paired difference from the level alone). A level change inside a pass starts
its count again, and a first pass whose level differs from the second's flies
again at the second's (up to twice). The difference of the two spreads and
its within-flight σ come from a paired bootstrap that resamples the exposures
of both passes with shared draws, over the rates both measured. Flights of
the same two record sets in one run (Retry) average; σ adds the
between-flight scatter — this run's own once three flights measure it, never
below 0.4 points (run 18's L repeats at one level: +0.43, +0.06, +0.77). The
picture shows the difference beside its meter as **Δ +0.8±0.4** for one
flight, or **Δ̄7 +0.1±0.2** averaged over seven, on every
flight with stored records, neutral within max(0.5, 2 σ), amber beyond, when
the meter also tints the bar past ◇ amber; a Verify gone stale strikes its
readouts and hides Δ.
Run 16 read the same stored records at 2.66, 2.22 and 1.27 % across three
Verifies flown stored-after-new, while the new set repeated at 3.01 and
3.09 %: the per-spread errors (about 0.3 points) missed that scatter. Each rate's ring is the median radius of six
exposures, its error 1.48 MAD / √6; a spread's error adds its largest and
smallest rings' errors over the mean radius. Run 13 read each rate's ring
from two exposures, the larger of the two by construction, so one
exposure's scatter went straight into the spread: four Verifies of the same
records spread 2.5–4.4 % on L, whose ring flew 50 ms exposures (half R's,
clipped at the least gain) and scattered 13.8–14.7 px at 40 Hz. The picture
shows each spread with ± its error; a flown list the choices outdated reads
struck and the glyph pending. A plain window picture drops single
peak-held pixels (fewer than two lit neighbours). With nothing to write the slot reads **✓ Records stand** only once
Verify passed; before that **? Records unconfirmed**, neutral, its tooltip
counting the axes the fit confirmed (consistent or refines). A Fit whose
every axis is unconfirmed or without evidence marks its rail step **?**
with a grey underline, never a check: Verify decides. A confirmed override writes the records after Fit without a passed
Verify, marked provisional.
Each sends `{kind: "mirror", role, camera, record}` for each selected eye
whose record changes, through `saveToController`; an eye that stands is not
sent. The store then commits a new binding, since the binding names every
record's ID. While the drivers are on, the controller store
defers the write and the button shows **Queued**. **Export** writes the
observations and step pictures as `fovea.mirror-dynamics/v3` JSON.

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

## Open questions

- **Duty tolerance at low duty** (owner decision). Pattern passes a duty
  no more than 10 points above the set duty, so at 1 % a bound of 9.9 %
  passes: eleven times the set duty. The readout now shows the set beside
  the bound (**≤ 9.9% / 1**). Whether the tolerance should be relative at
  low duty stays open.
