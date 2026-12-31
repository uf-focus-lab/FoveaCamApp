# Mirror Dynamics

Use **Calibration → Mirror Dynamics → Live calibration** to measure each
mirror's resonance, Q, gain and delay, check them, and save them to the
controller as mirror records. The app drives the mirrors through the motion
planner and captures the samples directly. No FCAP is required.

The calibration is six steps along the rail at the top: **Aim**,
**Pattern**, **Axes**, **Scan**, **Fit** and **Verify**. Each step ends in
one picture with a green or red mark. **Next** stays disabled until the
current step passes; **Retry** runs it again. After a failure **Retry** takes
the place of **Next**. Click a passed step on the rail
to look at its picture again.

## Before you start

1. Stop other scans and recordings, return the mirrors to neutral and
   connect the configured left, center and right cameras. Each fovea
   selected for measurement needs working trigger and exposure strobe lines.
   The app asks the controller for its baseline drive profile while it
   measures; the header shows **Baseline** once granted. If it shows
   **Lifted**, the run stops.
2. Fix the rig and one small LED in place, away from bright reflections,
   within the steerable part of the wide image. Set the LED to a steady PWM
   signal. **1,000 Hz and 1% duty** gives a 10 µs flash every millisecond.
3. Enter the LED frequency and duty (200–2,000 Hz, 0.1–10%). Start with the
   default 0.5 V drive amplitude (0.05–4 V). **Aim limit** (default 20 V)
   caps every mirror command; **Auto gain** lets Aim set the fovea gain.
   Select **Both**, **Left** or **Right**, and choose **Frequency response**
   or **Quick**. Settings are kept for the next session.
4. Choose **Start**.

Development builds add a **Simulated** toggle that runs the procedure on a
simulated rig. A simulated run is outlined in amber, marked **SIM** on the
rail, and never saved.

## 1 Aim

Each view shows a ring at its centre, the LED spot and a line from the
centre to the spot, with the offset Δx, Δy in pixels, the mirror pose
being commanded in volts and the fovea gain. Outside the ring an amber
arrowhead on the ring points the way the spot has to move. The ring is amber
while the spot settles and turns green once it stays inside for three
frames. With **Auto-align** on, the wide view marks
the LED it found, reads its position in wide-camera pixels, and the app
steers both mirrors onto it. The wide view's check means one flashing LED
was found; alignment is judged in the fovea views.
A dashed outline on the wide view, one per eye in its colour, shows where
an LED can sit for that mirror to reach it under the aim limit, labelled
with the eye and the limit (**L ±5 V** at the top-left, **R** at the
bottom-right, so both stay readable where the outlines coincide); a region
too small to see is drawn as a small ring. It appears as soon as Aim
starts; with both eyes the LED must sit inside both. The wide view's
caption lists the volts of the pose each eye's aim uses, parallax included;
before any eye has aimed it shows the range over working distances
(**L 16.8–27.1 V**). ▲ marks the eyes that could not aim past the limit.

An eye that can reach the LED is aimed even when the other cannot. An eye
whose LED lies outside the aim limit, or that no pose inside it lets see
the LED, returns to neutral and its tile says so; past the limit the footer
names it and the volts it would need (**L needs 27.1 V**), the same
whatever the limit. Select only the other eye to measure it alone. The wide
view also names **No LED**, **Several spots** (each marked) or **Scene
flickers**. An amber pose means the drive will not fit under the aim limit
there: pick another LED position or raise the limit.

A red mark names the problem and the picture shows it: **No LED** (nothing
drawn), **Dim** (a dashed circle on the faint blob), **Saturated** (a
filled spot), **Several spots** (a red × on each) or **At edge** (the touched
frame edge in red). Fix the LED, gain, threshold or
reflections and choose **Retry**. With **Auto-align** off, move the LED into
the ring of each neutral fovea.

When the cameras disagree about one cause, every tile names it:
**Several LEDs** (any camera sees more than one) or **LED not flashing**
(the foveas see a steady spot the wide flicker search cannot find).
A spot counts only when it stays in place from one frame to the next, and a
problem is named only once it lasts; while the gain is still settling Aim
stays blue. **Auto gain** never climbs more than 6 dB above where it started,
and holds once Aim passes. **Next** clicked while Aim is green is kept even
if a later frame flickers: the step advances on the next green check.

## 2 Pattern

The mirror sweeps across the LED during one exposure, so the LED draws a
row of dots. The app picks the sweep rate and amplitude (shown as Hz ·
centre ± amplitude V, the commanded x span)
so the dots stay apart whatever the drive amplitude. Ticks mark where the dots should fall for the
frequency you entered. Every dot under a tick is green; a tick with no dot turns red. Dots are drawn
as capsules as long as the LED pulse smeared them. The caption also shows
the pulse clock fitted from separate short exposures.

Readouts: **◔ Δ**, the pulse clock's error against the frequency you
entered, and **⋯ Δ**, the dot pitch's, each red past 3 %; duty; dots
matched against dots expected; and the pulse clock. The pulse clock counts
only light near where Aim saw the LED, so a faint stray blob elsewhere in
the frame does not upset it. Hover the readouts for both readings and the sweep gain the mirror reached; hover the sweep
for the probe's pixels per volt and its ± spread, and the swing check. The
dot pitch is timed on the swing the camera measured over whole sweep
periods, from where its pulses land, never on a model of the mirror. An eye
without a dot pitch fails Pattern with **Dot pitch not measured** (⋯ Δ — in
red), and the sweep tooltip says why. When the dots are too short to measure, the duty shows the bound
**≤ N%** in grey, with a check when that bound already rules out long dots;
without the check its tooltip says the bound is too loose to decide.
Hover it for how bright this LED's pulses are (the slowest ring's turning
point against full scale, one pulse against what the clock needs) and the
duties that brightness supports. The LED may not emit the duty you set: a
pattern table with 1% rows emits 0.1% as 1%; the range then reflects the
light it actually emits. It passes within 3% of the frequency and 10
percentage points of the duty with every dot present.

- **Off comb**: the dots drift away from the ticks. The frequency is wrong.
- **Long dots**: the duty is higher than entered.
- **Not flashing**: one continuous streak. The LED is on steadily.
- **Missing dots** (red ticks), **Clipped** (red strip outline), **Saturated**:
  lower the gain or duty, or re-aim.
- **No pulse clock**: the clock reads **none** in red, after up to three
  batches of clock flashes; hover it for the reason.
- **LED too bright for slow rings**: at the least gain the slowest ring's
  turning point would still clip. Lower the duty (or the LED current) into
  the range the duty tooltip gives.
- **LED too dim for the pulse clock**: even the highest gain cannot see one
  pulse. Raise the duty into the range the duty tooltip gives.
- **Mirror did not move**: the dot ends coincide. Check the drive.
- **Dots cannot be parted**: the mirror cannot sweep fast or far enough for
  this LED. Lower the PWM to the frequency shown, or raise the aim limit.

The scan uses the frequency measured here.

## 3 Axes

The mirror steps along x, then along y. The picture is zoomed onto the rest
spot so the dashed box, how far the full drive amplitude reaches, fills
most of it. Arrows show each step from the rest spot; the dashed lines show
the directions the steering calibration expects. Red shading marks any part
of the zoomed view beyond the frame edge.
Readouts: pixels per volt on each axis and the angle between them.

It fails when a step is not seen, points the wrong way, the axes are far
from square, or the box leaves the frame. Without a steering calibration the
direction is not checked and its glyph stays grey. In that case the readout shows
the largest amplitude that fits: lower **Drive** and start again.

## 4 Scan

A grid shows one zoomed trail per eye, axis and frequency, all of one eye
at the same scale so the streak shortens as the frequency rises, outlined grey
(waiting), pulsing blue (running), green with a check (good) or red
(rejected). The response plot
fills point by point. Keep the rig and LED still.

Each ring exposure picks its own gain so the trail stays below full scale,
and the still dot is one short LED pulse, so the trails read as thin lines.
A ring that still clips at the least gain is shortened, then split into
arcs of the period exposed one by one and added up; one that never stops
clipping marks its cell **Saturated** and shows its clipped frame with the
full-scale pixels in red. At fast rates a trail only a few pixels long
cannot be told from the still dot: the cell reads **flashes** and the fit
uses its flashes alone. That is not a failure.

A rejected cell (red, dashed outline) names its reason: **Clipped**,
**Saturated**, **Flashes** (too few) or **Rings** (too few). A cell measured
from flashes alone has a dotted outline. A cell whose ring would be too
short to read never flies rings, so it cannot fail for them; it shows its
flashes. After Fit, a cell or row label the fit had trouble with carries a
warning mark; hover it for the issue. Click a rejected cell to measure it
again. If the
planner refuses the drive, the step fails with the refusal; lower the
amplitude.

### Resonance ladder

With **Frequency response**, Scan ends with the resonance ladder: each
mirror is driven along one axis at 200–340 Hz in 10 Hz steps, then in 2 Hz
steps around its peak, x then y, under a minute per axis. Under the grid a
2 × 2 panel (eyes in rows, axes in columns, all on the same scales) shows
each axis's response (image amplitude per volt) against frequency, the
fitted curve, the resonance f₀ as a band and line, the stored f₀ dashed,
and three streak thumbnails beside it, captioned **lo**, **pk** and **hi**
with their tone. The caption reads **f₀ · Q · ◇** stored. A ✕ marks a tone
the planner refused; a grey tick one the LED's PWM aliases or that never
arrived; a hollow grey dot one too small (under 1 px) to fit, or whose
frames disagreed or sat at a limit even after flying it again; an amber ▲ a
read above the scale. A panel whose readouts are struck through in red
failed (no resonance fits, or the fine tones miss the peak): that axis is
not fitted. The default 1 kHz LED works for every
tone; keep the LED and the rig still. Hover a panel for the intervals, the
gain and the exposure it used.

## 5 Fit

The plots show the measured points and the fitted curve over the measured
range. Below them, the f₀ strip draws each axis's resonance interval as a
bar with a tick at the fit, the controller's stored value as a hollow
diamond, and the highest measured frequency as a dashed line. The strip runs
to twice the stored resonance; a bar that runs further ends in an open
chevron. The table lists f₀, Q and τ; hover a value for its interval.

After **Frequency response** f₀ and Q come from the resonance ladder (to
about ±0.1–0.3 %), and the gain and τ from the scan blocks; τ's interval
includes the ladder's f₀ and Q uncertainty and 15 µs of exposure timing.

Each axis's mark compares the fit with the stored record: a green check when
the stored value lies inside the measured interval (a **Quick** run usually
only checks the stored record this way), red when it lies outside
(**Conflicts**). An amber mark appears only with nothing stored and a wide
interval (**provisional**): repeat with **Frequency response** to narrow it.

## 6 Verify

The app applies to the planner, for this run only, the records a save would
leave on the controller under your Keep | Replace answers (an unanswered
conflict flies as replaced; an axis this study has no evidence for keeps its
stored record). Over each eye a two-line list shows, per axis, every value
that differs from the stored record as stored → flown, or = when the axis
flies as stored. It draws
a circle at three rates, zoomed so the largest ring fills most of the view, light and thin to dark and thick, each labelled
with its rate. The solid rings use the new records;
the dashed rings use the records already on the controller, or none. With
good records the solid rings lie on top of each other. The headline is a
meter of the radius spread across the rates against the 5% line, read as
**x.x% / 5**; the spread with the stored records is the hollow tick and the
small number beside it, each with ± its scatter over the exposures. Each rate
flies both record sets in turn at one brightness, so drift during the step
moves both alike; the foot of each picture reads **Δ◇** — the new spread minus
the stored one ± its scatter, averaged over this run's Verify flights of the
same records.
The picture behind the rings is the light the new records traced, with the
noise floor cut to black. It passes at 5% or less. A rate with no ring shows
as a red dotted circle. A rate whose compensated drive plus the planner's
overshoot margin would pass the aim limit is not flown: the step says **No
room under the aim limit** with the numbers.
The rings fly at their own gain, as in Scan, so each one reads as a thin
circle.

After Verify the rig stays leased: change a Keep | Replace answer and Verify
returns to pending; **Retry** flies the new set. Changing it back restores
the pass.

On steps that drive the mirrors (Pattern, Axes, Scan, Verify) the header
shows a small gauge: the largest command the planner sent this step against
the aim limit (hover for both eyes). It turns red only when a command passed
the limit, and that step fails naming the eye.

## Save

At Verify the primary button is **Save**: it unlocks when Verify passes and
the run changes something, and writes exactly the records Verify flew; it
then ends the run. Until then it shows what blocks it: ⇄ and the number of
open conflicts, or the lock. With nothing to write it reads **✓ Done**,
which releases the rig. A run stopped after a passed Verify keeps its Save
in the records row. When an
eye's rings spread wider with the new records than with the stored ones by
more than the scatter of their rate-by-rate difference explains, the button
turns amber with ⚠ (hover for both spreads and the difference); it still saves. A ladder that failed keeps that axis as
stored: the row reads **kept · ladder failed** (click it for the ladder);
the other axes go on to Verify and Save.
When nothing would change the records row reads **✓ Records stand** once Verify
passes, and before that by **? Records unconfirmed** (hover for how many axes
the fit confirmed); after a save it reads **✓ Saved hh:mm**. A Fit that
confirms no axis (every one **?** or **–**) shows **?** on the step rail, not
a check. **Provisional…** beside it saves after Fit
without a passed Verify, after a confirmation. If the drivers are on, the write waits and the button shows
**Queued**. **Export** writes the observations and step results as JSON.

A Fit that fails offers nothing to keep, replace or save: its table shows
the fitted values struck through in red. In the Fit table a value at the
edge of its search (**⇥**, such as Q 100) is amber: a limit of the search,
not a measurement. A delay at zero reads **—**: not measured.

**Mirror records** is the full table, Controller · Measured · Saved as, per
axis; fold it to one row per eye, controller f₀ against what a save leaves
(a low window opens folded). During Aim the gain that the
stored records describe is drawn under it (dashed: right eye). A mark stands
beside each axis:

- **✓ consistent**: the stored f₀ lies inside a measured interval no wider
  than ±2%. The stored axis is kept.
- **✓ refines**: a narrower interval, within ±2%, that still holds the
  stored f₀. The axis's measured values are written.
- **? cannot confirm**: the stored f₀ lies inside the interval, but the
  interval is wider than ±2%. The stored axis is kept.
- **no evidence** (hatched mark and bar): the study cannot bound f₀ (its interval
  reaches the search edge or lies far past the highest rate measured, as
  in Quick). The stored axis is kept; it is never a conflict.
- **✓ verified**: once Verify passes every answered axis reads ✓; hover it
  for what the fit alone said.
- **Conflicts** (⇄, violet): a decision, not a failure: the stored f₀ lies
  outside the measured interval. Once answered the mark shows the answer,
  ◇ kept or → replaced.
  Choose **Keep** (the stored axis stays) or **Replace** (the fit's measured
  values are written, after a confirmation) in the Keep | Replace switch.
  Save waits until every conflict has an answer; Verify keeps your answers.
  The f₀ strip joins the fit to the stored ◇ with a violet line and reads
  the gap, **⇄ −3.0** Hz; the Fit step on the rail reads **⇄** and the count
  until the last one is answered. After Stop the answers show, read-only.
  An amber **±N%** beside the switch means the fit's own interval is wider
  than ±2%: it contradicts the stored value without pinning a better one,
  so Replace trades a precise stored f₀ for a looser one.
- No mark: nothing is stored, so the fit is written.

A save writes only values that are measurements. A measured value pinned at
its search limit (Q at 100, an f₀ interval at its edge, delay 0) or without
an interval is amber in Measured; in Saved as it stays as stored (or the
nominal mirror's, with nothing stored), muted and dotted. Hover either for
the reason.

After a save the columns keep their names: Controller is the record before
the save and Saved as is read back from the controller, marked ✓ where it
was written and = where it is unchanged.

If the controller cuts the mirrors itself (for example when the computer
stalls long enough for its lease to run out), the step fails with the cause,
such as **Controller cut the mirrors: host stalled**, at once whatever the
run is doing, and **Start** becomes **Re-arm**: press it to switch the mirror
output back on, then **Start**. While the output is off for any other reason,
the top bar shows **halted**: switch it on before **Start**.

**Stop** ends the run at any step. If restoring the rig fails, **Start**
stays disabled with the reason; check the rig, then close and reopen Mirror
Dynamics. The app halts the mirrors, steers them to
neutral, restores the cameras and releases the rig. Wait for it to finish
before starting a tour.

For saved scans, open **Recording and demo**. See the
[recording requirements](../../spec/application/mirror-dynamics.md#record-a-trace).
