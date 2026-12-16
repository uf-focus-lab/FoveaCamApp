# Mirror Dynamics

Use **Calibration → Mirror Dynamics → Live calibration** to measure how
long one or both foveas take to respond to a mirror command. The app drives
the mirrors and captures the samples directly. No FCAP is required.

## Set up one LED

1. Stop other scans and recordings, return the mirrors to neutral and
   connect the configured left, center and right cameras. Each fovea
   selected for measurement needs working trigger and exposure strobe lines.
   Use controller firmware 2.6 or later with the 120 Hz filter.
2. Fix the rig and one small LED in place, away from bright reflections.
   Place it within the steerable part of the wide image. The app uses
   the rig’s camera calibration to find the LED and aim the mirrors. Set the LED to a steady PWM signal.
   **1,000 Hz and 1% duty** gives a 10 µs flash every millisecond.
3. Enter the emitter frequency and duty cycle. The supported ranges are
   200–2,000 Hz and 0.1–10%. Start with the default 2 V amplitude.
4. Under **Measure**, select **Both** for a stereo measurement or
   **Left** or **Right** for a single-eye diagnostic. Leave **Auto-align** on
   and choose **Align**. Watch the wide image for the LED marker. The app
   searches for the emitter at different distances and refines each mirror
   position using its own image. Wait for **LED ready** in each selected view.
5. If alignment fails, check that exactly one pulsing LED stands out against
   a steady background. Check camera calibration, the entered frequency and
   any reflections. Reduce gain or duty if a fovea saturates. Increase gain
   or reduce threshold for a weak fovea signal. Stop and retry after changes.
   To aim manually, turn **Auto-align** off and move the LED into the
   marked area of each selected neutral fovea.

## Measure and review

Choose **Start calibration** and keep the rig and LED still. Each camera
exposes for half a PWM period. Lit and dark frames together reveal the
flash times relative to the controller clock. The LED frequency sets the
optical sampling reference. The drive frequencies are set separately.

During acquisition and review use the sweep selector to compare each
fovea’s **Alignment**, **Single frame** and **Sweep trail**. Single frame
shows the strongest usable exposure from the last batch for that sweep.
The trail takes the brightest value at each pixel over the whole sweep.
The images are display previews. Measurement uses sensor-resolution data.
Export the results before starting a new run.

### Frequency response

The default study takes a few minutes. Each of four axes (0°, 45°, 90°
and 135°) runs in both directions at 5, 10, 20, 30 and 40 Hz with a sine
drive, followed by a 10 Hz triangle. The app limits peak voltage at higher
frequencies to stay inside the scan speed limit. Each of the 24 sweeps
requests 96 exposures per selected eye.

The app fits horizontal and vertical sine sweeps, then predicts the
diagonal sweeps and the triangles. Compare the dots with the overlaid
curves. The error in pixels measures how closely the model predicts
motion after accounting for the static LED position. Triangle predictions
use the measured 10 and 30 Hz response, so sharper corners can differ.

The regression intercept estimates end-to-end optical delay as frequency
approaches zero. It includes filter and mechanical delay. The difference
from this baseline measures additional frequency-dependent lag. The JSON
export includes observations, model coefficients, pulse clocks, predictions
and fit errors. This diagnostic leaves active calibration unchanged.

### Quick timing

This shorter check takes about half a minute. The app sweeps X and then
Y with 208 short exposures per selected fovea on each axis.

Live plots show spot position against time from the mirror reversal.
They update after each eight-exposure visit. Positions initially use
exposure midpoints. A successful fit replaces these times with inferred
flash times and shows the validation delays. No plot preparation is needed.

**Stop and restore rig** ends the run early. The app restores the cameras and
checks the mirror state on exit. Wait for restoration to finish before
starting a tour.

Review the X and Y delays for each measured fovea, the fit error in pixels
and agreement with the held-out visits. If timing is ambiguous, check the PWM
settings and remove other light sources. If the two directions disagree, look
for movement, reflections or a spot leaving the image. Repeat after correcting
the cause.

**Export draft and observations** saves the timing result and the underlying
observations as JSON. A positive correction delays the camera trigger by the
reported number of microseconds. A single-eye export describes the measured
fovea only. A shared correction requires a successful run measuring both
foveas. The app leaves the active calibration unchanged. The result measures
total optical delay at this operating point, including the filter.

If the timing fit fails after the sweep, choose **Export rejected observations**
to inspect the recorded shutter edges and LED positions. This file contains
no accepted correction.

For saved scans, open **Recording and demo**. See the
[recording requirements](../../spec/application/mirror-dynamics.md#record-a-trace).
