#!/usr/bin/env python3
# ------------------------------------------------------
# Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
# This source code is licensed under the MIT license.
# You may find the full license in project root directory.
# -------------------------------------------------------
"""Stage 1 of docs/proposals/unified-calibration.md: what the mirrors, the platform and the focus really do.

Open Calibrate Drift in an app started with --agent-api, both foveas on a still,
textured target, then one of:

  python3 scripts/rig-artifacts.py run python3 scripts/rig-measure.py mirror
  python3 scripts/rig-artifacts.py run python3 scripts/rig-measure.py platform
  python3 scripts/rig-artifacts.py run python3 scripts/rig-measure.py focus --distance 1.5
  python3 scripts/rig-artifacts.py run python3 scripts/rig-measure.py focus --distance 3 --against REPORT

mirror    returns to each of 9 poses from four sides: spread per side, and how far
          the place reached depends on the side it came from
platform  a fovea as the angle sensor, mirrors still: returns from both sides at
          four motor phases, then a sweep in microsteps up and down
focus     the blur of the sharpest edges in each fovea; never refocus in between

Frames go to FOVEACAM_TEST_OUTPUT and are deleted once measured. The report is
printed and kept as JSON in --reports. The mirror output is switched off at the
end, whatever happens. No calibration is written.
"""
import argparse
import contextlib
import importlib.util
import json
import math
import os
import pathlib
import shutil
import sys
import time

import numpy as np

ROOT = pathlib.Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("drift_rig", ROOT / "scripts" / "drift-rig.py")
drift_rig = sys.modules.setdefault("drift_rig", importlib.util.module_from_spec(spec))
spec.loader.exec_module(drift_rig)
dsc = drift_rig.dsc
EYES = dsc.EYES

SIDES = {"+x": (1, 0), "-x": (-1, 0), "+y": (0, 1), "-y": (0, -1)}
AXES = ("pan", "tilt")
FULL_STEP = 0.3          # degrees of the joint: 1.8 of the motor through 6:1
SAME_PHASE = 1.2         # four full steps bring the driver back to the same currents
PHASES = {"full step": 0.0, "half step": 0.15, "quarter step": 0.075, "1/16 step": 0.01875}
PATCH = 384              # fovea px, of the feature that is followed


# -------------------------------------------------------------------- the rig

class Rig(drift_rig.App):
    """The drift app, its controller and the platform beside it."""

    def controller(self, command):
        self.ask("POST", f"{self.session.rsplit('/', 1)[0]}/controller/commands/{command}", {})

    @contextlib.contextmanager
    def powered(self):
        """The mirror output on, and off again however this ends."""
        try:
            self.controller("enable")
            until = time.monotonic() + 5
            while self.telemetry()["mirrorHalted"]:
                if time.monotonic() > until:
                    raise SystemExit("The mirror output did not switch on.")
                time.sleep(0.1)
            yield self
        finally:
            try:
                self.release()
            finally:
                self.controller("disable")

    def platform(self):
        """The one accessory that offers moveTo."""
        found = [p for p in self.ask("GET", "commands") if any(c["name"] == "moveTo" for c in p["list"])]
        if not found:
            raise SystemExit("No platform is connected: no accessory offers moveTo.")
        if len(found) > 1:
            raise SystemExit(f"Several accessories offer moveTo: {', '.join(p['peer'] for p in found)}.")
        return Platform(self, found[0]["peer"], {c["name"] for c in found[0]["list"]})


class Platform:
    def __init__(self, rig, name, offers):
        self.rig, self.name, self.offers = rig, name, offers

    def command(self, command, argument=None):
        body = {"doneMs": 15000, **({} if argument is None else {"argument": argument})}
        reply = self.rig.ask("POST", f"commands/{self.name}.{command}", body)
        return reply.get("value", reply) if isinstance(reply, dict) else reply

    def check(self, reach):
        """Refuses a run that would leave the platform's own limits."""
        limits = self.command("limits") if "limits" in self.offers else None
        for axis in AXES if limits else ():
            low, high = limits[axis]
            if low > -reach or high < reach:
                raise SystemExit(f"{axis} reaches {low} to {high} degrees; {reach} each way is needed.")

    def go(self, axis, angle):
        self.command("moveTo", {"pan": 0.0, "tilt": 0.0, axis: round(angle, 6)})

    @contextlib.contextmanager
    def moving(self):
        """Back at zero at the end; stopped where it stands when something fails."""
        try:
            yield self
        except BaseException:
            if "stop" in self.offers:
                self.command("stop")
            raise
        self.go("pan", 0.0)


def shoot(app, out, name, eyes=EYES):
    """Both fovea frames, gray; the files are deleted at once."""
    import cv2
    saved = app.call("quickCapture", {"path": os.path.join(out, name)})
    path = pathlib.Path(saved if isinstance(saved, str) else saved["value"]).resolve()
    frames = {}
    for eye in eyes:
        image = cv2.imread(str(path / {"L": "left.png", "R": "right.png"}[eye]), cv2.IMREAD_UNCHANGED)
        frames[eye] = image.astype(np.float32).reshape(*image.shape[:2], -1).mean(2)
    if pathlib.Path(out).resolve() in path.parents:
        shutil.rmtree(path)
    return frames


# ------------------------------------------------------------------- measuring

def shift(reference, frame, size=PATCH):
    """How far the middle of `reference` moved in `frame`, px; None when it is not found."""
    import cv2
    h, w = reference.shape
    x0, y0 = (w - size) // 2, (h - size) // 2
    a, b = dsc.flat(reference, 25), dsc.flat(frame, 25)
    needle = a[y0:y0 + size, x0:x0 + size]
    _, score, _, (x, y) = cv2.minMaxLoc(cv2.matchTemplate(b, needle, cv2.TM_CCOEFF_NORMED))
    if score < 0.6 or not dsc._textured(needle):
        return None
    start = np.float32([[1, 0, x], [0, 1, y]])
    stop = (cv2.TERM_CRITERIA_EPS | cv2.TERM_CRITERIA_COUNT, 50, 1e-7)
    _, found = cv2.findTransformECC(needle, b, start, cv2.MOTION_TRANSLATION, stop, None, 5)
    return np.array([found[0, 2] - x0, found[1, 2] - y0])


def to_angle(rig, eye, at, pixels):
    """A shift in the fovea image as a change of direction in the wide view's axes, rad."""
    H = rig.homography(eye, at)
    return H[:2, :2] / H[2, 2] @ pixels / (np.array(rig.focal) * rig.magnification.get(eye, rig.zoom))


def blur(frame, share=0.05):
    """Sigma of the edge spread, px, over the sharpest `share` of strong edges."""
    import cv2
    image = cv2.GaussianBlur(frame, (0, 0), 1.0)
    gx, gy = cv2.Sobel(image, cv2.CV_32F, 1, 0, scale=1 / 8), cv2.Sobel(image, cv2.CV_32F, 0, 1, scale=1 / 8)
    g = np.hypot(gx, gy)
    margin = 24
    inner = np.zeros(g.shape, bool)
    inner[margin:-margin, margin:-margin] = True
    ridge = inner & (g > 0.25 * np.percentile(g[inner], 99.9)) & (g >= cv2.dilate(g, np.ones((3, 3))) * 0.98)
    ys, xs = np.nonzero(ridge)
    if len(xs) < 50:
        return None
    if len(xs) > 20000:
        pick = np.linspace(0, len(xs) - 1, 20000).astype(int)
        ys, xs = ys[pick], xs[pick]
    along = np.arange(-20, 21, dtype=np.float32)
    ux, uy = gx[ys, xs] / g[ys, xs], gy[ys, xs] / g[ys, xs]
    profile = cv2.remap(image, (xs[:, None] + ux[:, None] * along).astype(np.float32),
                        (ys[:, None] + uy[:, None] * along).astype(np.float32), cv2.INTER_LINEAR)
    step = profile.max(1) - profile.min(1)
    sigma = np.sqrt(np.maximum((step / (math.sqrt(2 * math.pi) * g[ys, xs])) ** 2 - 1.0, 0))   # without the smoothing above
    return float(np.quantile(sigma, share))


def deviation(values):
    return np.std(np.array(values), axis=0, ddof=1) if len(values) > 1 else np.full(2, np.nan)


# ---------------------------------------------------------------------- mirror

def mirror_plan(span, returns, away):
    """(pose, side, direction to come from, direction to look at); the sides take turns so a slow drift hits all alike."""
    poses = [(x, y) for y in (-span[1], 0.0, span[1]) for x in (-span[0], 0.0, span[0])]
    sides = list(SIDES)
    return [(p, sides[n % 4], tuple(np.add(at, np.multiply(SIDES[sides[n % 4]], away))), at)
            for p, at in enumerate(poses) for n in range(returns)]


def mirror_report(visits):
    """visits: {eye: {pose: [(side, place in rad)]}}"""
    rows = []
    for eye, poses in visits.items():
        for pose, seen in sorted(poses.items()):
            by_side = {s: np.array([v for side, v in seen if side == s]) for s in SIDES}
            if any(len(v) < 2 for v in by_side.values()):
                rows.append({"eye": eye, "pose": pose, "found": len(seen)})
                continue
            mean = {s: v.mean(0) for s, v in by_side.items()}
            within = np.sqrt(np.mean([deviation(v) ** 2 for v in by_side.values()], axis=0))
            rows.append({"eye": eye, "pose": pose, "found": len(seen), "repeat": within.tolist(),
                         "all": deviation([v for _, v in seen]).tolist(),
                         "hysteresis": [float(mean["+x"][0] - mean["-x"][0]), float(mean["+y"][1] - mean["-y"][1])]})
    return rows


def run_mirror(app, out, rig, args):
    plan = mirror_plan(args.range, args.returns, args.away)
    visits, reference = {e: {} for e in EYES}, {}
    with app.powered():
        for n, (pose, side, start, at) in enumerate(plan):
            app.aim(drift_rig.aim_at(start, args.depth * 1000, rig.baseline), rest=0.05)
            command = drift_rig.aim_at(at, args.depth * 1000, rig.baseline)
            app.aim(command)
            for eye, frame in shoot(app, out, f"mirror-{n}").items():
                moved = shift(reference.setdefault((eye, pose), frame), frame)
                if moved is not None:
                    visits[eye].setdefault(pose, []).append((side, -to_angle(rig, eye, command[eye], moved)))
            print(f"{n + 1}/{len(plan)}", file=sys.stderr, flush=True)
    return {"away": args.away, "range": list(args.range), "returns": args.returns, "poses": mirror_report(visits)}


def show_mirror(report):
    print(f"mirror: {report['returns']} returns per pose from {report['away'] * 1e3:.0f} mrad away, mrad")
    print("  eye pose found   repeat x / y     from x sides  from y sides")
    good = [r for r in report["poses"] if "repeat" in r]
    for r in report["poses"]:
        tail = "  not measured" if "repeat" not in r else (
            f"   {r['repeat'][0] * 1e3:.3f} / {r['repeat'][1] * 1e3:.3f}   {r['hysteresis'][0] * 1e3:+.3f}        {r['hysteresis'][1] * 1e3:+.3f}")
        print(f"  {r['eye']}   {r['pose']}    {r['found']:3d}{tail}")
    for eye in EYES:
        mine = [r for r in good if r["eye"] == eye]
        if mine:
            rms = lambda key: np.sqrt(np.mean(np.square([r[key] for r in mine]), axis=0)) * 1e3
            print(f"  {eye} rms: same side {rms('repeat')[0]:.3f} / {rms('repeat')[1]:.3f}, any side {rms('all')[0]:.3f} / {rms('all')[1]:.3f}, "
                  f"side dependence {rms('hysteresis')[0]:.3f} / {rms('hysteresis')[1]:.3f}  (the solver assumes 0.3)")


# -------------------------------------------------------------------- platform

def return_plan(returns):
    """(axis, phase, side, angle to come from, angle)"""
    return [(axis, phase, side, at + side * SAME_PHASE, at)
            for axis in AXES for phase, at in PHASES.items() for n in range(returns) for side in (1, -1)]


def sweep_plan(span, per_step):
    """(axis, way, angle): up and down in microsteps, each way entered from beyond its first angle."""
    count = round(2 * span / FULL_STEP * per_step)
    angles = [-span + i * FULL_STEP / per_step for i in range(count + 1)]
    return [(axis, way, at) for axis in AXES for way, order in ((1, angles), (-1, angles[::-1])) for at in [None, *order]]


def harmonics(angles, errors, periods):
    """Amplitudes of the errors that repeat every so many degrees, solved together with a line."""
    t = 2 * math.pi * np.asarray(angles)[:, None] / np.array(periods)
    A = np.c_[np.cos(t), np.sin(t), np.ones(len(t)), angles]
    x = np.linalg.lstsq(A, np.asarray(errors), rcond=None)[0]
    return {f"{p:g}": float(math.hypot(x[k], x[k + len(periods)])) for k, p in enumerate(periods)}


def return_report(places):
    """places: {(axis, phase): [(side, rad)]}"""
    rows = []
    for (axis, phase), seen in places.items():
        by_side = [[v for s, v in seen if s == side] for side in (1, -1)]
        if min(map(len, by_side)) < 2:
            continue
        one = math.sqrt(np.mean([np.var(v, ddof=1) for v in by_side]))
        rows.append({"axis": axis, "phase": phase, "one_side": one, "both_sides": float(np.std([v for _, v in seen], ddof=1)),
                     "gap": float(np.mean(by_side[0]) - np.mean(by_side[1]))})
    return rows


def sweep_report(sweep):
    """sweep: {(axis, way): [(degrees, rad)]}. Errors are from the best line of both ways together."""
    rows = []
    for axis in AXES:
        ways = {w: np.array(sweep.get((axis, w), [])).reshape(-1, 2) for w in (1, -1)}
        if min(map(len, ways.values())) < 8:
            continue
        every = np.vstack(list(ways.values()))
        way = np.r_[np.ones(len(ways[1])), -np.ones(len(ways[-1]))]
        A = np.c_[every[:, 0], np.ones(len(every)), way]
        fit = np.linalg.lstsq(A, every[:, 1], rcond=None)[0]
        error = every[:, 1] - A @ fit
        full = np.abs(every[:, 0] / FULL_STEP - np.round(every[:, 0] / FULL_STEP)) < 1e-6
        rows.append({"axis": axis, "scale": float(fit[0] / math.radians(1)), "gap": float(2 * fit[2]), "rms": float(np.sqrt(np.mean(error**2))),
                     "rms_whole_steps": float(np.std(error[full])), "worst": float(np.abs(error).max()),
                     "harmonics": harmonics(every[:, 0], error, (FULL_STEP / 2, FULL_STEP, SAME_PHASE)),
                     "error": [[float(a), int(w), float(e)] for a, w, e in zip(every[:, 0], way, error)]})
    return rows


def run_platform(app, out, rig, args):
    platform = app.platform()
    platform.check(args.span + SAME_PHASE)
    eye = args.eye
    command = drift_rig.aim_at((0.0, 0.0), args.depth * 1000, rig.baseline)
    axis_of = {"pan": 0, "tilt": 1}
    sign = {"pan": 1, "tilt": -1}     # positive tilt turns the rig up, y points down
    places, sweep, reference = {}, {}, {}

    def look(key, name, axis):
        time.sleep(args.settle)
        frame = shoot(app, out, name, (eye,))[eye]
        moved = shift(reference.setdefault(key, frame), frame)
        return None if moved is None else float(-sign[axis] * to_angle(rig, eye, command[eye], moved)[axis_of[axis]])

    returns, steps = return_plan(args.returns), sweep_plan(args.span, args.microsteps)
    with app.powered(), platform.moving():
        app.aim(command)
        for n, (axis, phase, side, start, at) in enumerate(returns):
            platform.go(axis, start)
            platform.go(axis, at)
            place = look((axis, phase), f"return-{n}", axis)
            if place is not None:
                places.setdefault((axis, phase), []).append((side, place))
            print(f"returns {n + 1}/{len(returns)}", file=sys.stderr, flush=True)
        for axis in AXES:
            platform.go(axis, 0.0)
            look((axis, "sweep"), f"zero-{axis}", axis)
        for n, (axis, way, at) in enumerate(steps):
            if at is None:
                platform.go(axis, -way * (args.span + FULL_STEP))
                continue
            platform.go(axis, at)
            place = look((axis, "sweep"), f"sweep-{n}", axis)
            if place is not None:
                sweep.setdefault((axis, way), []).append((at, place))
            print(f"sweep {n + 1}/{len(steps)}", file=sys.stderr, flush=True)
    return {"platform": platform.name, "eye": eye, "returns": return_report(places), "sweep": sweep_report(sweep)}


def show_platform(report):
    print(f"platform {report['platform']}, seen by the {report['eye']} fovea, mrad")
    print("  axis  arriving at     one side  both sides  gap between sides")
    for r in report["returns"]:
        print(f"  {r['axis']:5s} {r['phase']:14s}  {r['one_side'] * 1e3:.3f}     {r['both_sides'] * 1e3:.3f}       {r['gap'] * 1e3:+.3f}")
    for r in report["sweep"]:
        print(f"  {r['axis']:5s} microstep sweep: rms {r['rms'] * 1e3:.3f}, worst {r['worst'] * 1e3:.3f}, whole steps {r['rms_whole_steps'] * 1e3:.3f}, "
              f"up against down {r['gap'] * 1e3:+.3f}, scale {r['scale']:.4f}")
        print("        repeating every " + ", ".join(f"{p} deg {a * 1e3:.3f}" for p, a in r["harmonics"].items()))
    if not report["returns"] and not report["sweep"]:
        print("  the target was not found in the fovea")


# ----------------------------------------------------------------------- focus

def run_focus(app, out, rig, args):
    with app.powered():
        app.aim(drift_rig.aim_at((0.0, 0.0), args.distance * 1000, rig.baseline))
        looks = [shoot(app, out, f"focus-{n}") for n in range(args.frames)]
    values = {e: [b for b in (blur(look[e]) for look in looks) if b is not None] for e in EYES}
    return {"distance": args.distance, "blur": {e: float(np.median(v)) if v else None for e, v in values.items()},
            "spread": {e: float(np.std(v)) if v else None for e, v in values.items()}}


def show_focus(report, others=()):
    print("focus: sigma of the sharpest edges, fovea px (focus untouched between distances)")
    for r in sorted([*others, report], key=lambda r: r["distance"]):
        print(f"  {r['distance']:5.2f} m  " + "  ".join(f"{e} no edges" if r["blur"][e] is None else f"{e} {r['blur'][e]:.2f} +- {r['spread'][e]:.2f}" for e in EYES))


# ------------------------------------------------------------------------- CLI

def arguments(argv=None):
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--store", default=dsc.STORE)
    p.add_argument("--connection", default=drift_rig.CONNECTION, help="the running app's agent-connection.json")
    p.add_argument("--reports", default=str(ROOT / ".worker-logs" / "stage1"), help="folder the JSON report is kept in")
    sub = p.add_subparsers(dest="mode", required=True)
    m = sub.add_parser("mirror")
    m.add_argument("--returns", type=int, default=20, help="per pose, a multiple of 4")
    m.add_argument("--range", type=float, nargs=2, default=(0.11, 0.09), metavar=("X", "Y"), help="half spans, rad")
    m.add_argument("--away", type=float, default=0.03, help="how far each return comes from, rad")
    q = sub.add_parser("platform")
    q.add_argument("--returns", type=int, default=10, help="per side and phase")
    q.add_argument("--span", type=float, default=0.6, help="half span of the sweep, degrees")
    q.add_argument("--microsteps", type=int, default=8, help="sweep points per full step")
    q.add_argument("--settle", type=float, default=0.5, help="s to stand still before a shot")
    q.add_argument("--eye", choices=EYES, default="R")
    for s in (m, q):
        s.add_argument("--depth", type=float, default=4.0, help="metres to the target")
    f = sub.add_parser("focus")
    f.add_argument("--distance", type=float, required=True, help="metres to the target")
    f.add_argument("--frames", type=int, default=5)
    f.add_argument("--against", nargs="*", default=[], help="reports of other distances to show beside this one")
    return p.parse_args(argv)


def main():
    args = arguments()
    out = os.environ.get("FOVEACAM_TEST_OUTPUT")
    if not out:
        raise SystemExit("Run it through scripts/rig-artifacts.py.")
    others = [json.loads(pathlib.Path(path).read_text()) for path in getattr(args, "against", [])]
    rig, _ = drift_rig.angle_to_volts(args.store)
    run = {"mirror": run_mirror, "platform": run_platform, "focus": run_focus}[args.mode]
    began = time.time()
    report = {"kind": args.mode, "at": time.strftime("%Y-%m-%dT%H:%M:%S"), **run(Rig(args.connection), out, rig, args)}
    report["seconds"] = round(time.time() - began)
    folder = pathlib.Path(args.reports)
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / f"{args.mode}-{time.strftime('%Y%m%d-%H%M%S')}.json"
    path.write_text(json.dumps(report))
    if args.mode == "focus":
        show_focus(report, others)
    else:
        {"mirror": show_mirror, "platform": show_platform}[args.mode](report)
    print(path)


if __name__ == "__main__":
    main()
