# Mirror Dynamics

Use **Calibration → Mirror Dynamics → Live calibration** to measure each
mirror's resonance, Q, gain and delay, and to save them to the controller as
mirror records. The app drives the mirrors through the motion planner and
captures the samples directly. No FCAP is required.

## Set up one LED

1. Stop other scans and recordings, return the mirrors to neutral and
   connect the configured left, center and right cameras. Each fovea
   selected for measurement needs working trigger and exposure strobe lines.
   The app asks the controller for its baseline drive profile while it
   measures; the header shows **Baseline** once granted. If it shows
   **Lifted**, the run stops.
2. Fix the rig and one small LED in place, away from bright reflections.
   Place it within the steerable part of the wide image. The app uses
   the rig’s camera calibration to find the LED and aim the mirrors. Set the LED to a steady PWM signal.
   **1,000 Hz and 1% duty** gives a 10 µs flash every millisecond.
3. Enter the emitter frequency and duty cycle. The supported ranges are
   200–2,000 Hz and 0.1–10%. Start with the default 0.5 V drive amplitude (0.05–4 V).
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

Choose **Start calibration** and keep the rig and LED still. Each axis of
each mirror is driven with a small sine at every study frequency.
**Frequency response** uses nine frequencies from 10 to 160 Hz; **Quick**
uses 10, 40 and 80 Hz. At each step the cameras take short exposures one
LED pulse wide, then a few long exposures over whole drive periods. The
progress row shows the current frequency and axis with the counts per eye.

If the planner refuses the drive, the run stops with the refusal. Lower the
amplitude and start again.

During acquisition and review use the selector to compare each fovea's
**Alignment**, **Single frame** and **Sweep trail**. The images are display
previews. Measurement uses sensor-resolution data.

The plots show the response magnitude and phase lag against frequency with
the fitted model. The fit table lists f₀, Q, τ and the gain with their
bounds; hover a value to see the bounds. A row marked as provisional has a
bound at the edge of the search range. Repeat with a larger amplitude or
more frequencies.

**Mirror records** compares the record already on the controller with the
new measurement and the record that will be saved. An earlier record
narrows to the overlap with the new measurement. Values with a wide
interval show in the warning color.

**Save records** exports the observations as JSON and writes one mirror
record per measured fovea to the controller. If the drivers are on, the
write waits until they are off and the button shows **Queued**.

**Stop and restore rig** ends the run early. The app restores the cameras and
returns the mirrors to neutral on exit. Wait for restoration to finish before
starting a tour.

For saved scans, open **Recording and demo**. See the
[recording requirements](../../spec/application/mirror-dynamics.md#record-a-trace).
