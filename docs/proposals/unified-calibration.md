# Unified calibration (proposal)

Status: PROPOSED 2026-12-24. Built and tested on synthetic data only: the pattern
(`app/lib/target-pattern.ts`), the detector and its reference (`scripts/target-detect.py`), the
reference solver (`scripts/rig-solve.py`) and its port with the adapter to today's records and the
live preview (`app/lib/rig-*.ts`), and the [capture run](../spec/application/calibrate-rig.md) that joins
them. None of them has solved a rig capture. Numbers marked **[syn]**
come from those tools. Numbers marked **[rig]** were measured on the rig on 2026-12-24.

One app, one capture and one solve replace Calibrate Intrinsic, Calibrate Extrinsic and
Calibrate Distortion. Calibrate Drift becomes the same solve with almost everything frozen.
Calibrate Dynamics stays: it measures the mirror over time, this measures it at rest.

Numbers marked **[sim]** are 1 sigma from the observability study
(`scripts/platform-calibration-observability.py`: 49 poses per display placement, 5 mirror
visits per pose, dots at 0.05 px, platform and mirror at 0.3 mrad, display flat to 0.1 mm).
They assume the model is right, so they are lower bounds. Numbers marked **[data]** come from
the 81 poses recorded in July and the active store. One fovea pixel is 0.035 mrad, one wide
pixel 0.31 mrad.

## Summary

1. A display (or printed board) shows small ArUco markers for identity and dots for precision.
   One static pattern serves the wide camera and the foveas.
2. The rig looks at it from many poses, at two distances nobody measures.
3. One bundle adjustment solves the lens, both eyes, the target and the platform together.
4. The platform's angles are starting values only. **[sim]** Dropping them loosens nothing the
   runtime uses; the platform's worth is that it moves the rig unattended.
5. Today's largest errors are not noise. They are a swapped axis, a magnification bias, a
   hand-edited lens and a geometry that is only a baseline.

---

# Part 1: Today's process

## 1.1 Data flow

| Step | Captured | Fitted | Stored | Used by |
| --- | --- | --- | --- | --- |
| Intrinsic | Checker or marker corners, wide | `cv::calibrateCamera`, flags 0 (`core/src/Vision.cpp:704-731`) | `calibrate-intrinsic/<id>`, Camera record | Undistort, every wide pixel-to-angle |
| Extrinsic | Per pose: fovea corners, mirror volts, one wide angle (`calibrate-extrinsic/session.ts:323-374`) | A2V, V2A cubics; A2H quadratics; magnification (`app/orchestrator/calibration.ts:134-168`) | `calibrate-extrinsic/<id>` raw, Steering record | Motion kernel, fovea views, recordings |
| Distortion | Live view | Nothing | Nothing | The operator's eye |
| Drift | Markers, or three-camera scene matches | 2 angles + roll per eye | Triple config, Steering record | Kernel (angles), host (roll) |
| Dynamics | Mirror test drives, read back by the foveas | Mirror response | Mirror record | Kernel, firmware guard |

The firmware stores Steering records and never evaluates them (`firmware/src/Store.cpp:119`).
All pointing geometry runs in `lib/Motion` on the host.

## 1.2 Modelling assumptions

| Assumption | Where | True? |
| --- | --- | --- |
| Each eye pivots at (±B/2, 0, 0) from the wide camera | `lib/Motion/Lane.cpp:67-75`, `lib/Motion/Calibration.cpp:37-46`, `app/lib/stereo.ts:79-97` | Height and depth of the pivots ignored |
| B = 200 mm when unset; the active config does not set it | `app/lib/calibration-data.ts:54-57` | A default, not a measurement |
| Both eyes look along the wide camera's angle to the centre marker | `calibrate-extrinsic/dataset.ts:24-32` | Only if marker spacing = B, board parallel to the baseline |
| Pan/tilt compose as "x about X, y about Y" | `app/lib/projection-geom.ts:113-145`, called from `app/lib/marker.ts:46-49` | Axes are swapped |
| The view is orthographic (1000 marker sides away) | `app/lib/marker.ts:48` | No viewpoint, no depth |
| Magnification is the plain mean of quad-area ratios | `app/lib/coordinate-conversions.ts:86-126` | Biased, see 1.3 |
| Each marker is its own plane with its own pose | `calibrate-intrinsic/session.ts:618-623` | Discards the known board layout |
| fx and fy differ; k3 is free | `core/src/Vision.cpp:717` | Pixels are square; k3 is not measurable at 25° |
| The mirror's viewpoint does not move | A2H, everywhere | Moves 8 mm for a 40 mm camera-to-mirror distance |
| V2A and A2V are separate fits | `app/orchestrator/calibration.ts:134-168` | Not exact inverses; the kernel iterates around it |

## 1.3 Error budget [data]

| Source | Size | Kind |
| --- | --- | --- |
| Steering fit, held out | 0.34-0.40 mrad rms | Mostly structured: left and right residuals correlate 0.58 / 0.30, neighbours in y 0.6 |
| of which common to both eyes | 0.32 mrad | Wide lens, board, platform |
| of which each eye alone | 0.23 / 0.33 mrad | Upper bound on mirror repeatability |
| Wide marker noise | 0.07-0.08 mrad | Random |
| Swapped axes | 2.3 % aspect at 0.15 rad, 8 fovea px at the frame edge | Systematic |
| Magnification | +2.0 % from marker edge bloom, −1.2 % from averaging a term in 1 − 0.75 θ² | Systematic |
| Board turning with respect to the rig | 0.2 mrad per eye at 0.15 rad and 5.8 m, more when nearer | Systematic |
| Pivot depth ignored | 1.5 mrad for 20 mm at 0.15 rad, calibrated at 5.8 m and used at 1.5 m | Systematic, invisible in the residuals |
| Active lens record against its raw solve | 1.6-1.7 mrad rms, 3.5 mrad max after alignment | Systematic |

Two earlier explanations change:

- The bloom term accounts for the stored magnification (9.31 / 9.34) against scene matches
  (9.11-9.20): 9.31 / 1.0204 = 9.12, 9.34 / 1.0204 = 9.15.
- The left eye's gain changed 4.6 % (x) and 8.7 % (y) between February and July; the right
  changed 0.6 % and 1 %. Both saw the same distances, so distance or mirror offset cannot be the
  cause. Something changed in the left mirror or its drive.

## 1.4 Ranked weaknesses

1. **The active wide lens was refitted by hand to commanded platform angles.** Its fx/fy is
   1.0106 where markers read 1.003 ± 0.003, and its k3 is −51.7. Scripts beside the store did
   it; the record does not say so. It rescaled directions 1.5-1.8 %. A lens sitting 85-105 mm off
   the platform axis would cause the same apparent stretch (plausible, not proven).
2. **Pointing depends on depth through three numbers per eye; the model has one shared number.**
   All data came from 5.7-5.9 m, so no residual shows it.
3. **Swapped axes in `transformPoints`** (`projection-geom.ts:113-145`). Calibrate Distortion and
   the visualizer use the same function, so the check agrees with the mistake.
4. **Magnification bias** (`coordinate-conversions.ts:86-126`).
5. **Marker corners.** 0.1-0.3 px and biased by bloom. Twelve or so per frame, where a display
   offers hundreds of dots.
6. **Single-frame samples.** One detection, no repeat visit, so mirror repeatability has never been
   measured, only assumed.
7. **Nothing tells the operator the result is wrong.** RMS only; three views are accepted
   (`calibrate-intrinsic/contract.ts`), no holdout, no coverage, no confidence.
8. **Operator burden.** Two captures, two boards, a tape-measured spacing equal to the baseline, an
   on-screen ruler, and the order of steps matters.
9. **Coupling.** Any static change invalidates the mirror dynamics profile
   (`app/orchestrator/calibration.ts:360-373`), which depends on the steering gain alone.
10. **Lost evidence.** Platform angles are not recorded with extrinsic samples, nor are frames.

---

# Part 2: The new pipeline

## 2.1 Frames and gauges

The rig frame **is** the wide camera: origin at its optical centre, x right, y down, z forward.
This removes "wide extrinsic" as a concept. Everything else is placed relative to it.

| Freedom that no camera can see | Fixed by |
| --- | --- |
| Rig position and attitude in the room | Target pose is solved; the platform's zero is absorbed in it |
| Overall size | One length (2.7) |
| Eye attitude against mirror rest angle | Tilt is 0 at 0 V |
| Eye attitude against fovea principal point | Principal point at the image centre |
| Camera roll against mirror fold direction | Fold is measured from the camera's x axis |

## 2.2 Target

Dot (u, v) in display pixels, pitch p in mm per pixel:

```
X_t = ( p (u − u0),  p (v − v0),  w(u, v) )
w   = quadratic + cubic terms in u, v      (7 numbers, prior 0.5 mm at the edge)
X_r = R_i X_t + t_i                        (pose of the target in the rig frame at pose i)
```

A bow of 0.5 mm that is not fitted costs 0.77 mrad of wide direction at 3 m and 2.9 mrad with
the display turned 30°; fitted, it costs nothing measurable **[sim]**. So w is always solved.

A physical board uses the same equations: dots are marker corners, w has a 1 mm prior, and each
separately mounted board gets its own pose. In the solver a board is a placement of its own.

## 2.3 Platform (optional)

With a platform, the poses come from two fixed axes instead of being independent. The base frame
is the rig frame at the platform's zero:

```
X_r(i) = S(e_t, q_t, −θt_i) · S(e_p, q_p, −θp_i) · X_r(0)
S(e, q, θ) X = q + R(e, θ)(X − q)          rotation about the line through q along e
θ_i = commanded_i + m(motor phase) + ε_i   ε_i: robust prior 0.3 mrad
```

Every pose also has a small roll (prior 0.05 mrad) and play (0.05 mm per axis), so a pose is six
numbers with or without a platform; without one the axes are frozen and the six are free.

Eight numbers for two lines: three are the rig's attitude on the platform, three its lever arm,
one the axes' non-orthogonality, one the offset between them. `m` is an optional periodic term
for the pulley (360° and 60° of the joint). Angles are always free.

A lost full step (5.24 mrad) is absorbed and named: the dots place the pose, the robust prior
pulls with a bounded force, and a pose off by more than half a step is listed under
`platform_slip` **[syn]**.

What the drive delivers: a full step is 5.24 mrad at the joint, and open loop the joint lands
within about 0.26 mrad with or without microstepping. Moves therefore go to a 1.2° grid (four full
steps, the same motor phase every time) and always arrive from the same side.

| Reading used as | fx, dots alone | Eye pivots, d, gains |
| --- | --- | --- |
| 0.3 mrad prior | 1.85 px | Reference |
| Free angles, two rigid axes | 1.85 px | Unchanged |
| No platform, six numbers per pose | 1.88 px | 1-3 % looser |

Frontal target at 3 m **[sim]**. The platform is needed for its own geometry: rig lever arm, axis
offset, distance from the display to the rotation centre.

**A spherical parallel platform fits this model as it is.** Three coaxial cranks turn the rig about
one fixed point, by heading, pitch and roll in the order of the chain above: the pan axis is the motor
axis, the tilt axis is square to it and meets it at the centre. So:

| | Two motor axes | One centre |
| --- | --- | --- |
| Unknowns | 8 for two lines, 8 for the pulleys | 3 for the centre, 3 for how the rig is mounted |
| Offset and non-orthogonality of the axes | Measured | 0; a measured value names a wrong geometry or homing offset |
| Pose prior | 0.3 mrad, roll 0.05 mrad | The reported pose, 0.3 mrad on all three |
| Pulley term | Of the joint angle | Of each crank angle; not worth its unknowns before a run shows it |

The first solve needs no change. Two follow: the roll prior goes from 0.05 to 0.3 mrad (one constant), and the
eight axis numbers can become six (about 40 lines in `rig-model.ts` and the oracle, and new golden vectors).
A commanded roll would add a turn about the centre and its derivatives, about 15 lines more.

**Roll poses are not worth adding.** Eight poses at ±10° of roll in each of two placements tighten every camera
and mirror quantity just as eight more pan and tilt poses do, within 5 %. Only the centre's height (0.071 to
0.058 mm) and the mounting (0.39 to 0.29 mrad) gain more **[sim]**. Nothing unobservable becomes observable: the
panel's own turn already comes from the wide camera.

| One motor step, reference geometry | Crank and heading | Pitch or roll, three cranks each a step at random |
| --- | --- | --- |
| Full step at 6:1 (belt stage assumed 2:1) | 0.3° | 0.13° |
| 1/16 step at 6:1 | 0.33 mrad | 0.15 mrad |
| Rounding of a pose, rms | 0.055 mrad | 0.044 mrad |

A pan keeps every crank's motor phase, so a row of the grid is on one phase; a tilt turns the cranks by unequal,
fractional steps, so rows differ. Snapping a pose to whole full steps moves it by at most 0.14° and needs the
platform to do it.

## 2.4 Wide camera

```
x = X/Z, y = Y/Z, r² = x² + y²
x' = x (1 + k1 r² + k2 r⁴) + 2 p1 x y + p2 (r² + 2x²)
y' = y (1 + k1 r² + k2 r⁴) + p1 (r² + 2y²) + 2 p2 x y
u = f x' + cx,   v = f y' + cy
```

One f: the pixels are square. k3 is fixed at 0: at a 25° field r stays below 0.28 and r⁶ below
0.0005, so a k3 of 1 is worth 0.06 px while a free one absorbs other errors (−51.7 today). The
form is OpenCV's, so undistortion and the Camera record do not change.

If the residual map still shows structure above 0.05 px, add k3 or a small spline with a
prior. That is decided by the residual map, never by default: an unmodelled 0.05 px lens wave
costs 0.21 mrad frontal at 3 m, 0.11 at 1.5 m and 1.2 mrad with the display turned 30°
**[sim]**.

## 2.5 Eye

For each eye: attitude R_e, pivot P_e, focal length f_e, radial k_e, mirror incidence ι,
fold azimuth φ, camera-to-mirror distance d, camera decentre (e_x, e_y), mirror surface to pivot s.

Volts to mirror normal. v is the mirror's **settled** voltage as modelled by the motion node at
mid-exposure, so the dynamics calibration composes with this one and neither contains the other:

```
τ = T(v)                cubic in (vx, vy), no constant: 9 terms per axis
n0 = n(ι, φ)            normal at rest
n  = normal n0 tilted by τ about the mirror's own two axes
```

Reflection. The camera seen in the mirror is a virtual camera. M turns the resting virtual camera
into the steered one:

```
M = (I − 2 n nᵀ)(I − 2 n0 n0ᵀ)                          a rotation; I at rest
R = R_e M                                               virtual camera attitude
C = P_e + R_e ( M (e_x, e_y, −d)ᵀ + 2 s n )             virtual camera centre
g = R (0, 0, 1)ᵀ                                        gaze
u_f = f_e · D(k_e; π(Rᵀ (X_r − C))) + centre            D: radial factor, π: divide by z
```

The same in the camera's axes, which is what the solver computes and differentiates:

```
q = Mᵀ ( R_eᵀ (X_r − P_e) − 2 s n ) − (e_x, e_y, −d)ᵀ,   u_f = f_e · D(k_e; π(q)) + centre
```

The fold azimuth φ is 0 for the left eye and π for the right, so the linear terms of T have
opposite signs in the two eyes.

Three consequences, checked numerically against the formulas:

- **d does not bend the gaze.** With e_x = e_y = s = 0 the gaze always passes through P_e
  although the viewpoint travels 8.2 mm (d = 40) or 20.5 mm (d = 100). A 1 mm decentre or a
  0.5 mm surface offset moves the gaze about 0.1 mm, 0.03-0.04 mrad at 3 m. Depth-dependent
  pointing is caused by P_e, not by d.
- **d changes scale with depth**, by 1/(Z + d): 1.3 % at 3 m for 40 mm. It trades against f_e, so
  it needs two depths or a slanted target.
- **Image roll with steering is geometry**, not a fault: slope tan ι. [data] gives −0.578 and
  +0.604 rad/rad, ι ≈ 31°, on both eyes. Today A2H fits it blindly.

## 2.6 Parameters

Verdict = sigma against the tolerance the runtime needs: `pinned` ≤ 1, `weak` ≤ 10,
`unobservable` above. Sigmas are **[sim]**; eye values are relative to the wide camera.

| Parameter (count) | Unit | Tolerance | A: 1.5 + 3 m | B: 3 m only | C: today's markers, 3 m | Verdict A / B / C |
| --- | --- | --- | --- | --- | --- | --- |
| f wide (1) | px | 1.6 | 0.37 | 1.85 | 106 | pinned / weak / unobservable |
| cx, cy (2) | px | 1.0 | 0.17 | 0.52 | 36 | pinned / pinned / unobservable |
| k1, k2 (2); p1, p2 (2) | | k1 0.005 | k1 0.0002 | 0.0003 | 0.012 | pinned / pinned / weak |
| P_e x (2) | mm | 1 | 0.25 | 0.36 | 14 | pinned / pinned / unobservable |
| P_e y (2) | mm | 1 | 0.06 | 0.26 | 14 | pinned / pinned / unobservable |
| P_e z (2) | mm | 1 | 0.43 | 1.8 | 100 | pinned / weak / unobservable |
| Baseline, derived | mm | 1 | 0.35 | 0.39 | prior | pinned / pinned / prior |
| R_e pitch, yaw (4) | mrad | 0.2 | 0.05, 0.06 | 0.11, 0.12 | 4.6, 8.9 | pinned / pinned / unobservable |
| R_e roll (2) | mrad | 0.2 | 0.02 | 0.03 | 0.12 | pinned / pinned / pinned |
| T linear, gain (8) | % | 0.1 | 0.07-0.08 | 0.11-0.12 | 0.6-0.8 | pinned / weak / weak |
| T higher terms (28) | | | | | | weak in every case; correlated, harmless inside the travel |
| ι, φ (4) | mrad | 2 | 0.06 | 0.10 | 5 | pinned / pinned / weak |
| f_e (2) | % | 0.05 | 0.012 | 0.09 | prior | pinned / weak / unobservable |
| d (2) | mm | 1 | 0.45 | 2.8 | prior | pinned / weak / unobservable |
| e_x, e_y (4) | mm | prior 1 | prior | prior | prior | frozen |
| s (2) | mm | prior 0.5 | prior | prior | prior | frozen |
| k_e (2) | | prior 0 | solved | solved | frozen | reported by the solve |
| Target pose (6 per placement), w (7) | | | solved | solved | solved | nuisance |
| Display to rotation centre | mm | 1 | 0.29 | 0.56 | 12 | pinned / pinned / unobservable |
| Rig lever arm (3), axis offset (1) | mm | 1 | 0.06-0.23, 0.35 | 0.25-1.7, 0.77 | 98, 14 | pinned / weak, pinned / unobservable |
| Axis non-orthogonality (1) | mrad | 0.2 | 0.36 | 0.52 | 0.56 | weak, limited by the platform |
| Mirror error per visit (2 per eye) | mrad | prior 0.3 | solved | solved | solved | nuisance |

Two rows depend on frozen priors: without the priors on e and s, d loosens from 0.45 to 1.4 mm and
P_e z to 1.3 mm **[sim]**, and only their combination is known. The app reports d under that prior.

**The mirror repeats far better than this table assumed [rig].** It returns to centre within about
0.005 mrad per axis, and forward and reverse grids differ by 0.012-0.019 mrad rms, with no visible
hysteresis. The solver now takes 0.02 mrad per visit instead of 0.3. The 0.35-0.45 mrad residuals of
today's steering repeat exactly, so they are the error of today's fit, not of the mirror. What
changes, 1 sigma **[syn]** (both columns from the solver, 49 poses per placement):

| Parameter | 1.5 + 3 m, 0.3 mrad | 1.5 + 3 m, 0.02 mrad | 3 m, 0.3 mrad | 3 m, 0.02 mrad |
| --- | --- | --- | --- | --- |
| T gain, % | 0.07 | 0.008 | 0.17 | 0.02-0.03 |
| R_e pitch, yaw, mrad | 0.05, 0.06 | 0.02, 0.03 | 0.11, 0.12 | 0.08, 0.10 |
| P_e y, mm | 0.06 | 0.03 | 0.26 | 0.22 |
| f wide, px; P_e z, mm; d, mm | 0.23; 0.36; 0.39 | 0.22; 0.36; 0.37 | 1.4; 1.5; 3.1 | 1.4; 1.5; 3.1 |

The gains become nine times tighter and are pinned even from one distance. Lens, pivot depth and d
stay as they were: distance limits them, not the mirror. A held-out pose is predicted to 0.02 mrad
instead of 0.3, so the holdout becomes a sharp test of the model. A tight prior also makes flaws of
the model weigh more (6.4). R_e and P_e y in the 0.3 mrad columns are the study's.

**Drift** is this table with one row free: R_e, 3 numbers per eye, plus a common scale on f_e and
one depth per scene feature. Everything else comes from the record. Vergence offset remains
invisible without a known depth, and stays a named verdict (`vergence_unobservable`).

## 2.7 Scale, without a tape measure

| Quantity | Needs millimetres? |
| --- | --- |
| Wide lens, R_e, T, ι, φ, f_e, roll, drift | No |
| Pointing at something seen, by disparity or by vergence | No: only P_e / Z enters |
| Depth shown in mm, a typed distance, d, P_e, lever arms | Yes, one common factor |

The factor comes from the first of these that exists:

1. The display's pixel pitch, from its EDID size or diagonal and resolution. `scale: display`
2. A printed board's stated pitch. `scale: board`
3. The configured `baseline_mm`. `scale: baseline`
4. 200 mm. `scale_assumed`, shown beside every distance.

A wrong factor scales all lengths together. Pointing at a typed distance is then wrong by that
ratio; nothing else changes. EDID sizes are often rounded to a centimetre (up to 1 % on
27 inches), so the diagonal from the data sheet wins when typed.

## 2.8 If the operator skips something

| Skipped | Effect | Shown as |
| --- | --- | --- |
| Second distance | B column: P_e z, f_e and d weak | `single_depth` |
| Platform | Rig moved by hand between captures; axes and rotation centre not solved | `no_platform` |
| Rig motion altogether | Lens frozen from the last record; eyes solved against it | `lens_kept` |
| Display | C column; lens, d and f_e kept from the last record or their priors | `markers_only` |
| Pixel pitch | Lengths scaled by baseline | `scale_assumed` |

A result with a weak parameter can be applied. Weak and unobservable parameters are pulled to
the previous record by a prior, so skipping a step never makes the record worse than the last.

---

# 3. Patterns from TeleCanvas

## 3.1 Layout

The pattern is sized by angle, so it looks the same to the cameras at every distance. With Z
taken from the live wide view of the pattern's own corner markers:

| Element | Rule | At 3 m | Wide | Fovea |
| --- | --- | --- | --- | --- |
| Dot diameter | Z / 640 | 4.7 mm | 5 px | 46 px |
| Dot pitch | 2.5 × diameter | 11.7 mm | 12.5 px | 116 px |
| Marker, 4X4_250 | 6 modules, plus a light frame of one module, inside 3 × 3 dot cells | 24 mm, 32 with frame | 26 px | 233 px |
| Marker spacing | Every 6 cells, staggered | 70 mm | 75 px | 700 px |
| Dots on 27 inches | | about 1100 | all | about 85 per frame |

- The fovea frame (1440 × 1080) spans about 12 × 9 cells, so it always contains at least one whole
  marker and usually two.
- The panel needs about 40 identities at 3 m and 150 at 1.5 m, hence the 250-code dictionary, which
  the detector already has. Codes 0-185 name places; 186-249 name a corner and one of 16
  revisions. On a panel that needs more, the pattern covers the central part the codes can name.
- The detector finds dark markers on light only, so on the black background each marker has a
  light frame. The frame stays a dot's diameter away from every dot.
- A fovea frame without a corner marker cannot tell the revision, because placements look alike
  by design. The wide frame of the same pose vouches for it.
- A fovea frame is searched for markers at 1/8 size, where they look as they do to the wide
  camera: 50 of 50 random frames were named, against 48 at 1/4 **[syn]**.
- Markers name the dots. They are never used as measurements when dots are present.
- Dots, not rings or saddles: at 46 px a disc and a ring reach 0.004 px and 0.003 px **[sim]**,
  far below every other error, and a disc survives at 5 px in the wide view where a ring does not.
- Dot centres and diameters are whole display pixels (4.7 mm is 30 px on a 27 inch 4K panel).
- Green only on black. One colour channel avoids the stripe offset between subpixels, which the
  foveas resolve (one 4K pixel is 1.5 fovea px at 3 m), and gives the Bayer sensors their densest
  channel.
- Black background: symmetric bloom then grows a dot without moving its centre.

## 3.2 Circle-centre bias

The centre of an imaged disc is not the image of its centre. For a dot of this size the shift is
under 0.01 px at 30° **[sim]**, but it grows with the square of the diameter, to 1.2 fovea px at
30 mm and 1.5 m. The solver removes it: the centre of the image conic
`C' = H⁻ᵀ diag(1, 1, −ρ²) H⁻¹` is the image of a slightly moved point, so each dot is moved before
it is projected:

```
q' = q − (ρ² / q_z) ( z − (z · m) m )       m: target normal, z: optical axis, both in the camera
```

It is exact for a pinhole at any angle, and applies to all three cameras. The detector returns
plain centroids, and beside each the shift its own homography predicts, for consumers without a
solver.

## 3.3 Target display

Built: the app shows the pattern on a TeleCanvas display through `target.show`, `target.describe`
and `target.clear`, in the display's own pixels and with an answer once it is painted
([spec](../spec/application/calibration.md#target-display)). The pattern is static through a
placement, so one `done` is all the synchronisation needed; the revision in the corner markers
rejects any stale frame. The same layout exports as a PDF for a rigid printed board (not built).

## 3.4 Exposure

Dots must peak at 60-80 % of full scale in every camera. The wide camera and the foveas are set
separately from a one-second ramp at the start; exposures are whole multiples of the display's
refresh period (16.7 ms at 60 Hz) so backlight modulation cancels. Previous exposure is restored at
the end. Three-camera triggering is not needed: the mirrors are at rest.

## 3.5 Phase fringes (later, optional)

Fringes give a measurement at every pixel, useful for a residual lens surface and for the panel's
ripple. They need a new image per frame, a display-to-camera acknowledgement and a linear display
response. Build only if the dot residuals show structure the lens model cannot follow.

---

# 4. Detection

| Need | Exists | To add |
| --- | --- | --- |
| Named dots of a frame | Target detector node, `camera/<serial>/target` | |
| Averaging frames | | Mean of each dot's centres over N results |

The node (`core/src/TargetDetector.cpp`, `docs/spec/orchestration/core-frame-bricks.md#target`) is
the port of `scripts/target-detect.py`.
Radii are in lattice cells around the predicted dot, mapped to the image by the local Jacobian:

1. Background: the mean of the ring from 0.46 to 0.58 cells.
2. Centroid of value minus background, weight 1 to 0.38 cells, falling to 0 at 0.46. Signed:
   nothing is thresholded or clipped at zero, so background noise cannot bias it.
3. Repeat, re-centred, until it moves less than 1e-4 px.

It returns centre, peak, second moment, sigma and saturated count. A dot is rejected when it is
saturated, when its cell leaves the frame, or when its second moment is 20 % off the frame's median.

The predictions come from a homography, plus a cubic of its residual once 40 dots are found; it is
fitted first to the dots beside the markers, then twice to the whole frame. A marker that the others
contradict is dropped as `misread`. Faults: `no_target`, `wrong_revision`, `revision_mixed`,
`identity_conflict`, `too_few_dots`, `overexposed`.

Error against the true centroid, Bayer green, 4 frames averaged, 8 frames per row **[syn]**:

| Frame | Dots | rms, px | Bias, px | 99 %, px |
| --- | --- | --- | --- | --- |
| Wide, 3 m | 1039 | 0.012 | < 0.001 | 0.034 |
| Wide, 1.5 m | 4287 | 0.009 | < 0.001 | 0.029 |
| Wide, 3 m, sharp lens (blur 0.4 px) | 1041 | 0.024 | < 0.001 | 0.065 |
| Fovea, 3 m, display pixels resolved | 76 | 0.006 | < 0.001 | 0.017 |
| Fovea, 1.5 m | 69 | 0.006 | < 0.001 | 0.019 |
| Fovea, 1.5 m, defocus 6 px | 69 | 0.006 | < 0.001 | 0.020 |

It runs on its own native thread, on 16-bit raw green pixels before demosaicing (12-bit readout), and
never on the undistorted or preview image. Undistorting first would bake the old lens into the
new solve.

---

# 5. Capture

## 5.1 What the operator does

1. Open the target page on the display, full screen. Stand it about 1.5 m from the rig.
2. Press Start. Wait about 3 min.
3. Move the display to about 3 m, facing the rig. Press Continue. Wait about 3 min.
4. Look at the map. Press Apply.

The distances are suggestions; a ratio near 2 matters, their values do not. The same page
instructs with one line per step. With no platform each placement is one pose: the operator gives the
display another tilt and distance and presses Continue ([what that pins](../spec/application/calibrate-rig.md#solve)).

**Two frontal placements beat one slanted display.** Both pin the parameters on paper, but at
30-45° an unmodelled lens wave or panel ripple is amplified about fivefold. The cost is one move.
That holds with a platform; without one, tilts of about 20° are what tells the lens from the distance.
Focus must not change between placements: refocusing changes f_e. Both distances have to lie
within the foveas' depth of field; mild symmetric blur is harmless to dots, a refocus is not.

## 5.2 Per placement

Built, with the numbers as the [spec](../spec/application/calibrate-rig.md) has them; the repeat visit, the
search without a record and the stored mean frames below are not.

| Item | Value |
| --- | --- |
| Platform grid | 7 × 7 over the reachable box, up to ±15°, on the 1.2° full-step grid, serpentine, final approach always from the same side |
| Wide view | Mean of 4 frames, before and after the mirror visits; a difference above 0.05 px rejects the pose as `rig_moving` |
| Mirror visits per pose | 5 per eye: the dot-covered centre plus 4 spread over the travel, both eyes at once |
| Repeat visit | One of the 5 returns to a shared voltage from the opposite side, to measure mirror repeatability in every run |
| Settle, platform | Until the wide centroids move less than 0.05 px between frames, 1 s limit |
| Settle, mirror | Until the motion node reports the pose settled, then one discarded frame |
| Fovea frames | Mean of 4 per visit |
| Time per pose | About 1 s to move and settle, 5 × 0.3 s to visit, 0.5 s for the wide frames |
| Total | 49 poses, about 3 min |

Visit voltages are chosen from the current record so the eye lands on the display. With no
record, the first pose searches: a coarse 5 × 5 voltage grid until markers appear, then a linear
fit from three sightings.

## 5.3 What is kept

A capture folder, replayable without the rig:

- `capture.json`: camera modes and exposures, pattern layout and revision, display info, scale
  source, commanded platform angles, per visit the commanded volts and the modelled volts at
  mid-exposure, timestamps, app and firmware versions, record IDs in force.
- `dots.bin`: every centroid with identity, peak and moments.
- `frames/`: 16-bit mean frames, optional, about 4 GB for two placements. On by default until
  stage 4 is accepted.

---

# 6. Solve

## 6.1 Method

Gauss-Newton on normalised residuals; a step that raises the cost is halved:

```
minimise  Σ ρ( |u_dot − û_dot| / σ_dot )  +  Σ (parameter − prior)² / σ²
ρ = Huber at 2.5;  σ_dot from peak and size, floor 0.02 px
```

Per-pose (6) and per-visit (2 per eye) unknowns are eliminated by Schur complement, leaving 106
shared ones for two placements. Damping (Levenberg-Marquardt) was tried and crawls along the
valley between focal length and distance; halving the step converges.

1. Homographies give the first target poses.
2. Wide camera, target, platform axes and poses together.
3. The eyes against those poses: R_e, P_e, linear T, f_e; plain least squares, since the mirror's
   own error is the residual there.
4. Everything.
5. Drop dots beyond 5 sigma once, repeat 4.
6. Covariance gives sigmas and verdicts.

In 2 and 4 the Huber limit starts infinite and follows three times the median residual down to
2.5: a limit far below the residuals of a rough start makes every dot an outlier. The last
iterations of 4 and 5 use the exact curvature of the Huber cost, without which the answer is not
settled to the 1e-9 the TypeScript check needs.

With `scale: baseline` the solve uses the stated pitch, then multiplies every length by the
configured baseline over the solved one. Weak parameters are held at the previous record in a
second pass; the verdict stays what this capture alone could say.

**Recovery [syn].** One run per case from a start off by 4 mm, 5 mrad, 4 % of gain and 1 % of focal
length, 49 poses per placement; error and sigma beside 2.6. Over 12 smaller runs the errors are
their sigmas within 15 %.

| Parameter | 1.5 + 3 m: error, sigma | 3 m: error, sigma | Today's markers: sigma |
| --- | --- | --- | --- |
| f wide, px | 0.10, 0.22 | 2.4, 1.4 | 25 |
| P_e z, mm | 0.26, 0.36 | 1.7, 1.5 | 23 |
| R_e pitch, mrad | 0.010, 0.021 | 0.013, 0.078 | 3.8 |
| T gain, % | 0.011, 0.008 | 0.010, 0.026 | 0.7 |
| f_e, % | 0.002, 0.007 | 0.02, 0.09 | 0.9 |
| d, mm | 0.42, 0.37 | 1.1, 3.1 | 20 |
| Display to rotation centre, mm | 0.03, 0.12 | 1.1, 0.49 | 6.7 |

The marker column is tighter than in 2.6 because the solver also uses broad priors from the
drawings (100 px on f, 30 mm on P_e); the verdicts are the same. 20 % wrong dots, platform
angles wrong by up to 1 mrad and two lost steps in one run are absorbed. A model that is not the rig's is another matter: 6.4.

**Holdout.** One pose in seven is left out and predicted; where a placement has none, as by hand, one mirror visit of each eye. A second solve on everything gives the result that is applied. Its fovea error in mrad is the
number the app leads with, beside the previous record's error on the same poses.

## 6.2 Where it runs

TypeScript, pure, in the analysis worker: `app/lib/rig-solve.ts` over `rig-model.ts`,
`rig-problem.ts` and `rig-checks.ts`, checked against `scripts/rig-solve.py` on
`app/test/fixtures/rig-solve.json`: six captures, every parameter to 1e-9 (relative above 1),
the same verdicts, faults and dropped dots. Analytic derivatives.

Within one frame every unknown before the lens only turns and shifts the target, so a dot's
derivatives are written in 15 numbers (20 in the wide camera): a turn, a shift, the lens, the seven
surface terms. The frame's equations are summed in that basis and expanded once. That makes the
full size, 102 000 dots in 408 frames, **3 s in node** at low priority (14 s in numpy), 35 iterations of
under 0.2 s. A native port would buy nothing the operator notices.
`solveRig` gives the event loop a turn after each iteration, reports progress and stops on an
`AbortSignal`.

**250 wide dots per pose are enough**: at 0.3 mrad of mirror noise, f went from
0.23 to 0.27 px and P_e z from 0.36 to 0.37 mm **[syn]**. All dots are used anyway, since they cost seconds.

**During capture** `createRigPreview` (`app/lib/rig-preview.ts`) takes one platform pose at a time. It
places the new pose by its wide view, then takes at most two steps on everything captured so far; only
when the median residual says the fit is lost (above 2 sigma, as after the first pose of a placement)
does it settle from the start. It returns verdicts, sigmas, and the coverage of the wide sensor and of
each eye's travel. On the full-size capture f wide is unobservable after 2 poses, weak
from 3 and pinned by 19; 42 of 43 quantities are pinned at the end. An update costs 20 ms at first and
0.36 s at pose 98, against about 3 s to capture a pose. No subset of dots is needed.

## 6.3 Tests

| Test | Passes when |
| --- | --- |
| Synthetic recovery, no noise | Every free parameter to 1e-6 relative |
| Synthetic with noise, 50 seeds | Errors match predicted sigmas (chi-square within 10 %) |
| Independent numpy oracle, same data | Same cost and parameters to 1e-6 |
| Wrong-model runs (6.4) | No verdict claims `pinned` on a parameter off by more than its tolerance, or the document says so |
| Degenerate runs: one depth, no platform, markers only | The verdicts of 2.8 |
| July recordings | Refit below the present 0.34-0.40 mrad held-out |
| Golden capture from the rig | Stable parameters across code changes |

## 6.4 When the model is not the rig's

Each flaw alone, injected into the same synthetic capture (`scripts/rig-solve.py wrong`) **[syn]**.
Pointing error: where the wide image says a fovea looks against where it does, rms over the travel, the
error the runtime sees. Bias: against the run without the flaw. Tolerances: 2.6.

Two placements, 1.5 and 3 m:

| Flaw | Pointing error at 1.5 / 3 / 6 m, mrad | Largest bias, in tolerances | Pinned but off by more than its tolerance | Held out, mrad / px | Named |
| --- | --- | --- | --- | --- | --- |
| None | 0.01 / 0.01 / 0.01 | - | none | 0.019 / 0.051 | nothing |
| Panel ripple 0.05 mm | 0.02 / 0.01 / 0.01 | L.ry 0.7 | none | 0.020 / 0.051 | `halves_disagree`, `panel_shape` |
| Panel ripple 0.2 mm | 0.04 / 0.02 / 0.02 | R.ry 2.6 | none | 0.021 / 0.054 | `halves_disagree`, `panel_shape` |
| Lens wave 0.05 px | 0.03 / 0.02 / 0.02 | wide.k1 1.8 | none | 0.021 / 0.057 | `halves_disagree`, `lens_shape` |
| Lens wave 0.2 px | 0.09 / 0.06 / 0.05 | L.ry 10.3 | none | 0.030 / 0.115 | `halves_disagree`, `lens_shape`, `panel_shape` |
| One-sided bloom 5 % | 0.04 / 0.04 / 0.04 | wide.cy 0.1 | none | 0.019 / 0.051 | nothing |
| Mirror axes off by 20 mrad | 0.01 / 0.01 / 0.01 | absorbed by T | none | 0.019 / 0.051 | nothing |
| Row backlash 0.6 mrad | 0.01 / 0.01 / 0.01 | R.z 0.1 | none | 0.019 / 0.051 | `platform_backlash` |
| Row backlash 1.2 mrad | 0.01 / 0.01 / 0.01 | axis.nonorthogonality 0.5 | none | 0.019 / 0.051 | `halves_disagree`, `platform_backlash` |
| Mirror gain drifts 0.03 % | 0.02 / 0.01 / 0.02 | R.d 0.4 | none | 0.020 / 0.051 | nothing |
| Mirror gain drifts 0.3 % | 0.14 / 0.09 / 0.12 | R.d 3.8 | none | 0.037 / 0.051 | `halves_disagree`, `mirror_drift` |
| Mirror gain drifts 1 % | 0.28 / 0.22 / 0.29 | R.d 9.5 | none | 0.129 / 0.051 | `halves_disagree`, `mirror_drift`, `mirror_shape` |
| Steering wave 0.05 mrad | 0.03 / 0.02 / 0.02 | L.Tx0 0.6 | none | 0.026 / 0.051 | nothing |
| Steering wave 0.4 mrad | 0.23 / 0.19 / 0.19 | R.Tx0 6.9 | none | 0.154 / 0.051 | `halves_disagree`, `mirror_drift`, `mirror_shape` |

One placement, 3 m (`single_depth` is always named):

| Flaw | Pointing error at 1.5 / 3 / 6 m, mrad | Largest bias, in tolerances | Pinned but off by more than its tolerance | Held out, mrad / px | Named |
| --- | --- | --- | --- | --- | --- |
| None | 0.13 / 0.03 / 0.07 | - | none | 0.021 / 0.051 | nothing |
| Panel ripple 0.05 mm | 0.38 / 0.02 / 0.19 | R.d 4.4 | wide.cx 1.3 | 0.021 / 0.050 | nothing |
| Panel ripple 0.2 mm | 1.25 / 0.02 / 0.62 | R.d 20.1 | R.x 1.4 | 0.021 / 0.051 | `halves_disagree`, `panel_shape` |
| Lens wave 0.05 px | 1.22 / 0.05 / 0.62 | wide.cx 9.1 | none | 0.020 / 0.056 | `halves_disagree`, `lens_shape` |
| Lens wave 0.2 px | 6.51 / 0.22 / 3.32 | wide.cx 45.8 | none | 0.027 / 0.090 | `halves_disagree`, `lens_shape` |
| One-sided bloom 5 % | 0.08 / 0.04 / 0.08 | L.z 1.4 | none | 0.021 / 0.051 | nothing |
| Mirror axes off by 20 mrad | 0.13 / 0.03 / 0.07 | absorbed by T | none | 0.021 / 0.051 | nothing |
| Row backlash 0.6 mrad | 0.13 / 0.03 / 0.07 | L.d 0.6 | none | 0.021 / 0.051 | `platform_backlash` |
| Row backlash 1.2 mrad | 0.12 / 0.01 / 0.06 | L.d 1.5 | none | 0.021 / 0.051 | `platform_backlash` |
| Mirror gain drifts 0.03 % | 0.14 / 0.03 / 0.07 | R.z 0.3 | none | 0.021 / 0.051 | nothing |
| Mirror gain drifts 0.3 % | 0.24 / 0.09 / 0.12 | R.z 2.8 | none | 0.031 / 0.051 | `mirror_drift` |
| Mirror gain drifts 1 % | 0.37 / 0.24 / 0.26 | L.z 4.3 | none | 0.084 / 0.051 | `halves_disagree`, `mirror_drift`, `mirror_shape` |
| Steering wave 0.05 mrad | 0.12 / 0.04 / 0.07 | L.Tx0 1.1 | L.Tx0 1.1 | 0.023 / 0.051 | nothing |
| Steering wave 0.4 mrad | 0.21 / 0.20 / 0.22 | L.Tx0 8.5 | none | 0.107 / 0.051 | `halves_disagree`, `mirror_shape` |

What the solver now checks after every solve (`app/lib/rig-checks.ts`):

| Fault | Test | Effect on verdicts |
| --- | --- | --- |
| `halves_disagree` | The capture is split near / far, early / late, left / right, up / down. One linear step refits each half. A quantity that moves by more than 5 sigma of what chance allows is named | It is known no better than that move, and every sigma is stretched by the worst disagreement over 3 |
| `lens_shape` | Mean residual per 90 px cell of the wide sensor, over 0.01 px beyond noise | Lens parameters at best weak |
| `panel_shape` | Leftover height per 1/32 of the panel, over 0.02 mm beyond noise | None of its own |
| `mirror_drift` | Visit errors that grow with time and tilt together, over 0.02 % | Everything at best weak: a drifting gain passes for distance |
| `mirror_shape` | Visit errors above twice their 0.02 mrad | T at best weak |
| `platform_backlash` | Platform error arriving from below against from above, over 0.3 mrad | None: every pose's angle is free, so it does no harm |

Findings:

- **The holdout alone does not protect.** A panel ripple of 0.2 mm moves R_e by 2.6 tolerances and the
  held-out error by 0.002 mrad: the held-out poses share the flaw. The halves do not.
- **Biased parameters mostly cancel.** The 0.2 px lens wave moves R_e yaw by 2 mrad and cx by 6 px, and
  pointing by 0.09 mrad. The parameters are wrong, the calibration as a whole much less.
- **One distance is right only at that distance.** The same 0.05 px lens wave costs 0.05 mrad at 3 m
  and 1.2 mrad at 1.5 m. That is the strongest argument for the second placement.
- **Mirror axes off by 20 mrad are no flaw.** T gives the normal as a function of both volts, so
  its cross terms take them exactly.
- **Backlash is harmless**, at the 0.6 and 1.2 mrad measured between rows of stored captures.

What nothing catches:

- **One-sided bloom.** A centroid shift that is the same everywhere in the image is a lens centre. It
  moves all wide directions (0.04 mrad for 5 % of the dot's radius, 0.125 px), and nothing in a capture at one exposure can show it.
- **A 0.05 mm ripple seen from one distance**: cx 1.3 tolerances off and still pinned, 0.38 mrad at 1.5 m.
  With the 0.2 mm ripple `panel_shape` is named, but P_e x stays pinned at 1.4 tolerances.
- **A 0.05 mrad steering wave**: below the check. Pointing 0.02-0.03 mrad with two distances.

What the capture does about it:

| Flaw | Change |
| --- | --- |
| Panel ripple | Repeat one placement with the display turned 180°: the ripple turns with it. Two distances already reduce its effect at 1.5 m from 1.2 to 0.04 mrad |
| Lens wave | Keep both placements frontal, cover the sensor's corners at 1.5 m. If `lens_shape` is named, add k3 or a spline (2.4) |
| Bloom | Three poses repeated at half the exposure; a common shift of the dots is the bloom. Expose the wide camera low |
| Mirror gain drift | Repeat the first pose of each placement at its end, warm the drive up first. Measured forward and reverse grids leave no room for 0.3 % so far. If it is ever named, solve one gain rate per eye |
| Steering beyond a cubic | More visits spread over the travel (9 instead of 5), then higher terms in T |
| Backlash | None needed for the solve; approach from one side only where the commanded angle itself is used |

---

# 7. Runtime

## 7.1 Pointing

A target in direction (w_x, w_y) of the wide camera at depth Z. For eye e:

```
a_x = atan2( Z tan w_x − P_x,  Z − P_z )
a_y = atan2( Z tan w_y − P_y,  Z − P_z )          Z → ∞: a = w
volts = A2V_e(a)
```

This replaces the ±B/2 of `Geometry::eye` and `Lane.cpp` `eye()`. It is a few more operations per
sample with the same derivatives. `shift_rad` remains the operator's trim.

A2V_e and V2A_e stay cubics, now computed from the model on a dense grid rather than fitted to
noisy samples. They reproduce the model to 0.035 mrad and 0.03 V. R_e is inside them, so angles
stay in the wide camera's axes. Drift stays an additive angle at run time; a small rotation of
R_e is refolded into the polynomials when applied.

## 7.2 Fovea image to wide image

With ρ = 1/Z and r3ᵀ the third row of the virtual camera's R (camera to rig):

```
H(v, ρ) = K_w [ (1 − ρ C_z) R + ρ C r3ᵀ ] K_f⁻¹
```

maps an undistorted fovea pixel onto the wide image for a plane at depth Z facing the wide
camera. It replaces A2H, the stored magnification and the roll term with one expression
that is right at every depth. It runs once per frame in the host (`SteeringMap`,
`core/src/Motion.cpp:303`).

## 7.3 Where each part lives, and when

| Part | Today | Stage 3 | Stage 5 |
| --- | --- | --- | --- |
| Wide lens | Camera record | Same record, new values | Same |
| A2V, V2A | Cubic fits | Regenerated for one working depth, ±B/2 folded in | Pure angle, P_e separate |
| Pivot | ±B/2 | Exact at the working depth | Exact at every depth |
| Fovea homography | Quadratic A2H | Regenerated at the working depth | Exact formula |
| Firmware | Stores Steering | No change | No change |

Stage 3 changes no kernel, core or firmware code: an adapter writes today's record from the new
model (`to_records` in `scripts/rig-solve.py`): it pairs the kernel's angle to a point at the working
depth, with B the distance between the solved pivots, with the volts whose gaze meets that point.
On a synthetic rig with pivots about 4 mm off their nominal place, set for 3 m **[syn]**: pointing
0.04-0.05 mrad rms at 3 m (0.27 at the corners of the travel);
A2H 0.6 px rms and 1.7 px at the worst frame corner. Away from the working depth: 7.4. Stage 5 needs a core rebuild and no flash at any point.

## 7.4 Pointing against depth until stage 5

The kernel folds the pivot into A2V at the working depth Z_w and adds ±B/2 / Z itself. What is left,
as a tangent, is linear in 1/Z:

```
error = (1/Z − 1/Z_w) (P_z w − ΔP)        ΔP = (P_x ± B/2, P_y),  w the wide direction (tangents)
```

rms over directions up to 0.12 rad, twelve synthetic rigs around the store's baseline (`baseline_mm` is
unset, so 200 mm), pivots about 20 mm deep and 4 mm off **[syn]**, in mrad:

| Z_w, below; Z, right | 0.5 m | 1 m | 1.5 m | 2 m | 3 m | 5 m | 10 m | ∞ |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1.5 m | 6.9 | 1.65 | 0.02 | 0.81 | 1.61 | 2.28 | 2.77 | 3.25 |
| 3 m | 8.6 | 3.28 | 1.62 | 0.81 | 0.01 | 0.65 | 1.13 | 1.61 |
| 5 m | 9.2 | 3.93 | 2.26 | 1.45 | 0.64 | 0.01 | 0.49 | 0.97 |
| ∞ | 10.2 | 4.89 | 3.24 | 2.41 | 1.60 | 0.97 | 0.48 | 0.01 |
| 3 m, each eye corrected | 0.10 | 0.04 | 0.02 | 0.02 | 0.01 | 0.02 | 0.02 | 0.02 |
| 3 m, both eyes given one correction | 8.2 | 2.34 | 1.05 | 0.50 | 0.01 | 0.38 | 0.65 | 0.91 |

3 m is the best single choice: 1.6 mrad at both 1.5 m and ∞. At 0.5 m only part of the field is within the mirrors' travel.

**The host can remove it before stage 5.** `throughPivot` (`app/lib/rig-records.ts`, tested, not wired)
gives the direction to command instead: where the eye's line through its pivot crosses the working
plane, less the toe-in the kernel adds. It needs Z, which every session already passes, and three numbers per eye
(`gazePivot`: the pivot with decentre and surface offset folded in) beside B and Z_w. It must
be applied per eye; one shared correction removes only a third. Where it goes:

| Place | Reaches |
| --- | --- |
| `app/lib/stereo.ts:79` `inverseTriangulate`, with the pivots as a new argument | Manual Control, vergence, MirrorLink, Dynamics alignment: they already send own angles per eye |
| `app/modules/disparity-scope/session.ts:958` and `:967`, the per-eye track and IMM offsets | Disparity Scope |
| `app/modules/multi-fovea/planner/visits.ts:135`, `angles` as an [L, R] pair of own angles, which `core/src/Motion.cpp:180` accepts | Multi Tracking, fixed targets |
| Nothing on the host | Multi Tracking, moving targets: both eyes follow one track (`Motion.cpp:167-173`), so only the shared part can go into `feedParams` (`planner/live.ts:563`) until stage 5 |

A Z that is 10 % wrong at 1.5 m leaves about 0.3 mrad here, against 6.7 mrad in the toe-in itself.

---

# 8. Storage

| Record | Content | Size |
| --- | --- | --- |
| `rig-calibration/<id>` on the host | Schema 1. Solved parameters, sigmas, verdicts, scale source, priors used, capture ID, parent record | about 20 kB |
| Capture folder | 5.3 | about 10 MB, or 4 GB with frames |
| Camera, controller, schema 1 | Unchanged; k3 = 0 | 44 B |
| Steering, controller, schema 1 | Stages 3-4: written by the adapter | 388 B |
| Steering, controller, schema 2 | Stage 5: A2V, V2A (160), R_e, P_e (24), d, e, s, f_e, k_e (24), ι, φ (8), drift and roll (12), scale source and verdict bits (4) | 232 B of 482 available |
| Rig, controller, schema 1 | `baseline_mm` = distance between the solved pivots | 28 B |

- One ID, the content hash, names the whole calibration. The two Steering records and the Camera
  record carry their own hashes; the host record lists them, so a mixture is detected as
  `calibration_mixed`.
- The firmware keeps a record whose schema it does not know and marks it (`Store.cpp:102`,
  `125-143`), so schema 2 can be stored without a flash. The host codec must accept both.
- The mirror dynamics hash is reduced to what the profile depends on: the steering gain per eye,
  compared within 2 %. Recalibrating the geometry then keeps the dynamics profile.
- Old intrinsic and extrinsic records remain readable for recordings and rollback. They are not
  converted: they lack the information. Choosing one in Calibration Manager runs the old loader.
- Recordings embed the new record whole, beside the old field, until the viewer reads it.

---

# 9. Operator experience

One window, Calibrate Rig. No explanatory text; delayed tooltips hold definitions.

| Area | Content |
| --- | --- |
| Left | Three live views with found dots: green used, amber rejected, tooltip gives the reason |
| Centre | Coverage: wide sensor, each eye's voltage range, filled by residual size |
| Right | One bar per parameter: sigma against tolerance on a log scale, coloured by verdict, updating as rows complete |
| Bottom | Placement 1, Placement 2, Solve, Review, Apply |

Checks at each stage, visible rather than described:

1. **Before capture**: predicted dot grid over the live wide view.
2. **During**: residual vectors of the wide solve, magnified 500 times. Random arrows are good;
   a pattern is a lens or panel problem.
3. **Review**: held-out fovea error, old record and new, as two vector fields on one scale.
4. **Live check**: three-camera overlay at the current pose, old and new by a toggle. The mirrors
   use the candidate through the preview override; nothing is stored.
5. **Apply**: writes host and controller, reads the controller back, then states the ID.

Faults: `display_gone`, `scaled`, `overexposed`, `no_dots`, `rig_moving`, `platform_stalled`,
`eye_off_target`, `lens_not_covered`, `solve_diverged`. A fault skips the pose and marks it on
the map. The run stops only when a camera, the controller or the display is lost.

## What is deleted at stage 4

- Modules `calibrate-intrinsic`, `calibrate-extrinsic`, `calibrate-distortion`.
- `findPinholeProjection`, `transformPoints`, `fitMagnification`, and the two regressions as fitters.
- The marker servo used to centre each fovea on its own marker.

Kept: the loaders for old records, the platform sequence and map (they move to the new module),
the dictionary selector, Calibrate Drift, Calibrate Dynamics, `marker-tracker.ts` for Drift.

---

# 10. Stages

Size is new code with tests: S under 300 lines, M 300-1000, L above 1000. Rig time is
wall clock with the rig occupied.

| Stage | Delivers | Size | Rig | Usable result |
| --- | --- | --- | --- | --- |
| 0 | Repairs to today's process | S | 10 min | Better frame edges and magnification from existing data |
| 1 | Three rig measurements | S | 40 min | Real priors in place of assumed ones |
| 2 | Pattern, target page, dot detector, capture folder | M | 20 min | Captures; a repeatability number per run |
| 3 | Solver, oracle, adapter to today's records (built, **[syn]** only), then the depth hook of 7.4 | L | 30 min | The new accuracy at one working depth; with the hook at every depth, but for moving targets in Multi Tracking |
| 4 | Calibrate Rig window; old apps deleted | L | 30 min | One procedure |
| 5 | Pivot geometry in the kernel, exact homography, Steering schema 2 | M | 30 min | Right at every depth |
| 6 | Drift on the shared model | S | 10 min | Same equations everywhere |

### Stage 0: repairs

- Correct the axes in `transformPoints`.
- Magnification: divide out the bloom using the wide markers' own size against their spacing, and
  fit 1 − c θ² instead of averaging.
- Solve f with one value and k3 = 0.
- Recapture the wide lens with that solve: the corners behind the present records were not kept.
  Refit July's steering against it. Both are new records; the present ones remain.
- Record platform angles and 5 frames per sample.
- Narrow the dynamics hash (section 8), so the new records do not discard the mirror profile.

Accept: A2H error at the frame edge drops by at least half on the July set; magnification within
0.5 % of scene matches; held-out steering no worse than today's 0.34-0.40 mrad.

### Stage 1: rig measurements

| Measurement | Method | Decides |
| --- | --- | --- |
| Mirror repeatability | Rig still; 9 voltages, 20 returns each from 4 sides; fovea reads a fixed target | Measured: 0.005 mrad per axis at centre, 0.012-0.019 mrad between forward and reverse grids. The prior is now 0.02 mrad |
| Platform repeatability | Mirrors still; 1.2° steps back and forth. A fovea resolves 0.035 mrad per pixel, so it is the angle sensor | The grid rule, the periodic term, whether hold current matters |
| Depth of field | Dots at 1.5, 2, 3 and 4 m, focus untouched | The two placements |
| Panel shape | None separate: solved in stage 3, repeated with the display turned 180° | Whether w needs more terms |

The TriStepper holds with StealthChop and CoolStep, which may lower the holding current and widen
the dead zone. Repeat the platform test with the hold current fixed if it exceeds 0.3 mrad.

### Stage 2: pattern and capture

Accept, synthetic: centroid error under 0.02 px for 5 px and 46 px dots with blur, noise and Bayer
sampling. Accept, rig: repeated captures of one pose agree to 0.05 px in all three cameras;
every fovea frame on the panel is identified; one placement in 4 min or less.

### Stage 3: solver

Accept, synthetic: 6.3. Accept, rig: held-out fovea error at most 0.15 mrad beyond the measured
mirror repeatability (added in quadrature); two independent runs agree on P_e to 1 mm and on R_e to
0.1 mrad; the wide lens agrees with a run at other distances to 0.15 mrad across the sensor.

### Stage 4: one app

Accept: a person who has not seen it completes a run from the window alone; every fault in section 9
is provoked once; a rejected run leaves the store unchanged; the marker fallback completes with the
verdicts of 2.8.

### Stage 5: depth

Accept, synthetic: kernel, host and numpy agree to 1e-9 rad. Accept, rig: with the wide camera
pointing the foveas at the display at 1.5 m and then at 4 m, neither used in the solve, both eyes
land within 0.2 mrad beyond mirror repeatability. Compare with stage 3 on the same poses.

### Stage 6: drift

Accept: on recorded drift captures the shared model matches `drift-solve.ts` to 0.02 mrad; the
separate solver is then deleted.

## Expected accuracy

| Quantity | Today | After stage 3 | After stage 5 |
| --- | --- | --- | --- |
| Wide direction over the sensor | 1.6 mrad between two records of one lens | 0.1-0.25 mrad **[sim]**, limited by unmodelled lens shape | Same |
| Fovea pointing at the calibrated depth | 0.34-0.40 mrad | 0.02-0.1 mrad **[syn]**, by the lens and panel shape of 6.4 | Same |
| Fovea pointing at 1.5 m | Adds about 0.07 mrad per mm of ignored pivot depth at 0.15 rad | 1.6 mrad when calibrated for 3 m, 0.02 mrad **[syn]** with the hook of 7.4 | The lens and panel shape of 6.4 |
| Magnification | 2 % | 0.1 % at the working depth | 0.02 % **[sim]** |

The mirrors repeat to about 0.02 mrad **[rig]**, so they are not the limit. What limits pointing is
the shape of the lens and the panel (6.4) and whether a cubic follows the steering.

---

# 11. Risks

| Risk | Consequence | Response |
| --- | --- | --- |
| The foveas are not sharp at both distances | f_e and d stay weak | Closer pair (2 and 3 m: d 0.49 mm **[sim]**) or a slanted second placement, with its amplification of lens error |
| The left mirror's gain is still moving | Any calibration ages | The repeat visits in every run, and a gain comparison with the previous record |
| Temperature moves focus or mirrors within a run | Structured residuals | First pose repeated at the end; a difference is reported as `rig_drifted` |
| Panel ripple finer than the cubic | 0.02-0.04 mrad frontal at 0.05 mm | Accept; the 180° repeat shows it |
| Wide dots at 5 px are undersampled in green | Centroid error | Passes 0.02 px at a blur of 0.7 px, fails at 0.4 px (0.024) **[syn]**; raise to Z / 500 if the wide lens is that sharp |
| The mirror's two axes cross-couple or have hysteresis | T not single valued | Shown by the opposite-side visit; then the model needs history, which belongs to Dynamics |

# 12. Decisions for the owner

1. **Replace the hand-edited wide lens in stage 0?** Recommended: yes, with a 10 min recapture, as
   a new record, old one kept. Pointing will shift by up to 3.5 mrad at the edge until steering is refitted, which stage 0
   does in the same step.
2. **Two placements, about 1.5 and 3 m, focus untouched.** Is there room, and are the foveas usable
   at 1.5 m? If not, name the nearest sharp distance.
3. **Which display?** Its model gives pixel pitch, which is the only length the calibration needs.
   27 inch 4K is assumed.
4. **Delete the three old apps at stage 4**, keeping only readers for their records?
5. **Look at the left mirror** before stage 2? Its gain changed 5-9 % while the right stayed within 1 %.
6. **Working depth for stages 3 and 4**, until the kernel knows the pivots. Suggested: 3 m (7.4).
7. **Wire the depth hook of 7.4 in stage 3, or go straight to stage 5?** The hook is a few lines in three places
   and leaves moving targets in Multi Tracking uncorrected; stage 5 covers all of it in one place.
