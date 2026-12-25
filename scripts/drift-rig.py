#!/usr/bin/env python3
# ------------------------------------------------------
# Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
# This source code is licensed under the MIT license.
# You may find the full license in project root directory.
# -------------------------------------------------------
"""Rig validation of the three-camera drift self-calibration.

Open Calibrate Drift in an app started with --agent-api, point the rig at a
still, textured scene, then:

  python3 scripts/rig-artifacts.py run python3 scripts/drift-rig.py run

records a 5x5 grid of directions forward and in reverse and ten returns to the
centre, each a raw left / right and an undistorted wide image with both eyes'
commanded volts and angle and the modelled angle, then analyses the set: the
mirrors' repeatability, and one drift solved by the numpy reference and by
app/lib/drift-solve.ts from the same matches. The app measures on steering
without drift, so nothing stored changes. Output goes to FOVEACAM_TEST_OUTPUT
and is deleted with it; the report is printed.
"""
import argparse
import importlib.util
import json
import math
import os
import pathlib
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

import numpy as np

ROOT = pathlib.Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("drift_selfcal", ROOT / "scripts" / "drift-selfcal.py")
dsc = sys.modules.setdefault("drift_selfcal", importlib.util.module_from_spec(spec))
spec.loader.exec_module(dsc)

EYES = dsc.EYES
SESSION = "calibrate-drift"
CONNECTION = "~/Library/Application Support/fovea-cam-app/agent-connection.json"
SETTLED = 0.1e-3        # rad between the modelled and the commanded angle
REST = 0.3              # s to stand still before a shot, unless --rest; more than two exposures
RETURNS = 10
AWAY = ((0.8, 0.8), (-0.8, 0.8), (-0.8, -0.8), (0.8, -0.8), (0.0, 0.9))   # parts of the range the returns come from
FOLLOW = 1e-3           # rad off the centre: a tile counts for the returns if it moves by this much
TOLERANCE = 1e-9        # rad the two solvers may differ by


# -------------------------------------------------------------------- the app

class App:
    """The drift session of a running app, over its local Agent API."""

    def __init__(self, connection):
        link = json.load(open(os.path.expanduser(connection)))
        self.url, self.token = link["url"], link["token"]
        if urllib.parse.urlparse(self.url).hostname != "127.0.0.1":
            raise SystemExit("The Agent API must be on this machine.")
        live = [i["id"] for i in self.ask("GET", "instances")]
        having = [i for i in live if any(s["name"] == SESSION and s["active"] for s in self.ask("GET", f"instances/{i}/sessions"))]
        if len(having) != 1:
            raise SystemExit("Open Calibrate Drift first.")
        self.session = f"instances/{having[0]}/sessions/{SESSION}"

    def ask(self, method, path, body=None):
        request = urllib.request.Request(f"{self.url}/{path}", method=method, data=None if body is None else json.dumps(body).encode(),
                                         headers={"Authorization": f"Bearer {self.token}", "Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(request, timeout=20) as reply:
                return json.load(reply)
        except urllib.error.HTTPError as error:
            raise SystemExit(f"{path}: {error.code} {error.read().decode(errors='replace')[:300]}") from None

    def call(self, command, argument):
        return self.ask("POST", f"{self.session}/commands/{command}", {"argument": argument})

    def telemetry(self):
        return self.ask("GET", self.session)["telemetry"]

    def aim(self, angles, rest=REST):
        """Pins both eyes at raw own angles and returns the modelled ones once both stood still for `rest`."""
        for eye in EYES:
            self.call(f"pidOverride{eye}", {"value": {"x": float(angles[eye][0]), "y": float(angles[eye][1])}})
        for _ in range(100):
            t = self.telemetry()
            if (t["motion_status"] or {}).get("kind") == "halted":
                raise SystemExit("The mirror output is off.")
            if t["mirror"]:
                at = {"L": t["mirror"]["left"], "R": t["mirror"]["right"]}
                if all(math.hypot(at[e]["x"] - angles[e][0], at[e]["y"] - angles[e][1]) < SETTLED for e in EYES):
                    time.sleep(rest)
                    return at
            time.sleep(0.05)
        raise SystemExit(f"The mirrors did not reach {angles}.")

    def release(self):
        for eye in EYES:
            self.call(f"pidOverride{eye}", {"release": True})


# --------------------------------------------------------------------- record

def plan(span_x, span_y, side=5):
    """(name, direction): the grid row by row, the same in reverse, then the returns to the centre."""
    xs, ys = np.linspace(-span_x, span_x, side), np.linspace(-span_y, span_y, side)
    grid = [(i, j) for j in range(side) for i in (range(side) if j % 2 == 0 else reversed(range(side)))]
    steps = [(f"{way}-{i}{j}", (xs[i], ys[j])) for way, cells in (("forward", grid), ("reverse", grid[::-1])) for i, j in cells]
    for n in range(RETURNS):
        ax, ay = AWAY[n % len(AWAY)]
        steps += [(None, (ax * span_x, ay * span_y)), (f"centre-{n}", (0.0, 0.0))]
    return steps + [("follow-x", (FOLLOW, 0.0)), ("follow-y", (0.0, FOLLOW))]


def aim_at(gaze, depth_mm, baseline):
    """Raw own angles of both eyes looking at one point `depth_mm` away."""
    return {e: (math.atan(math.tan(gaze[0]) + dsc.SIGN[e] * baseline / 2 / depth_mm), gaze[1]) for e in EYES}


def angle_to_volts(store):
    """Each eye's commanded volts for an angle: the calibration's cubic, fitted as the app fits it."""
    rig = dsc.load_rig(store)
    grid = np.array([(x, y) for x in np.linspace(-130, 130, 27) for y in np.linspace(-130, 130, 27)])
    fits = {}
    for eye in EYES:
        angles = dsc.cubic_terms(grid) @ rig.v2a[eye]
        fits[eye] = np.linalg.lstsq(dsc.cubic_terms(angles), grid, rcond=None)[0]
    return rig, lambda eye, a: (dsc.cubic_terms([a]) @ fits[eye])[0]


def record(app, out, rig, volts, depth_mm, span, rest=REST):
    shots = []
    steps = plan(*span)
    try:
        for n, (name, gaze) in enumerate(steps):
            command = aim_at(gaze, depth_mm, rig.baseline)
            model = app.aim(command, 0 if name is None else rest)
            if name is None:
                continue
            saved = app.call("quickCapture", {"path": os.path.join(out, name)})
            path = saved if isinstance(saved, str) else saved["value"]
            shots.append({"name": name, "path": path, "gaze": list(gaze),
                          "command": {e: list(command[e]) for e in EYES}, "volts": {e: volts(e, command[e]).tolist() for e in EYES},
                          "model": {e: [model[e]["x"], model[e]["y"]] for e in EYES}, "at": time.time()})
            pathlib.Path(out, "session.json").write_text(json.dumps({"shots": shots}, indent=1))
            print(f"{n + 1}/{len(steps)} {name}", file=sys.stderr, flush=True)
    finally:
        app.release()
    return shots


# -------------------------------------------------------------------- analyse

def read_shot(shot, ghost=None):
    """The shot's images with the modelled raw own angles: the app saves both foveas as the sensors saw them."""
    capture = dsc.read_capture(shot["path"])
    if ghost:
        capture |= {e: np.maximum(capture[e] - ghost[e], 0) for e in EYES}
    return {**capture, "warped": False, "angle": {e: np.array(shot["model"][e]) for e in EYES}}


def ghosts(shots):
    """What each fovea sees wherever its mirror points, light that skips the mirror: the
    second darkest value of every pixel over the grid."""
    seen = [dsc.read_capture(s["path"]) for s in shots if s["name"].startswith("forward")]
    return {e: np.partition(np.stack([c[e] for c in seen]), 1, axis=0)[1] for e in EYES} if len(seen) > 5 else None


def tile_moves(a, b, rig):
    """How far each tile of one eye's frame shifted between two frames at about one pose, rad."""
    import cv2
    a, b = (cv2.GaussianBlur(np.log(v + 0.02 * float(np.ptp(v)) + 1), (0, 0), 3) for v in (a, b))
    a, b = (v - cv2.GaussianBlur(v, (0, 0), 60) for v in (a, b))
    found = [(at, dsc.match_eyes(a, b, (at, at))) for at, _ in dsc.tiles(a.shape, 8, 6)]
    return {tuple(at): (q - at) / rig.fovea_focal for at, q in found if q is not None}


def middle(moves, tiles=None):
    """The median over the tiles, or None below four."""
    kept = [v for at, v in moves.items() if tiles is None or at in tiles]
    return None if len(kept) < 4 else np.median(kept, axis=0)


def repeats(shots, rig, ghost):
    """The mirrors against themselves, fovea frame on fovea frame: no wide view, no geometry.
    Returns to centre against the first one, by the tiles that follow the mirror: a glow or a shadow
    that stays put would hide a real error. And each grid pose in reverse against forward, by all tiles."""
    by_name = {s["name"]: read_shot(s, ghost) for s in shots}
    out = {}
    for e in EYES:
        between = lambda a, b: tile_moves(by_name[a][e], by_name[b][e], rig) if a in by_name and b in by_name else {}
        far = [between("centre-0", f"follow-{axis}") for axis in "xy"]
        follow = {at for at in far[0] if at in far[1] and all(abs(abs(m[at][k]) / FOLLOW - 1) < 0.05 for k, m in enumerate(far))}
        centre = {n: middle(between("centre-0", f"centre-{n}"), follow) for n in range(1, RETURNS)}
        centre = {0: np.zeros(2), **{n: v for n, v in centre.items() if v is not None}}
        cells = {n[8:]: middle(between(n, n.replace("forward", "reverse"))) for n in by_name if n.startswith("forward")}
        out[e] = {"tiles": len(follow), "returns": {n: v.tolist() for n, v in centre.items()}, "reversal": {c: v.tolist() for c, v in cells.items() if v is not None}}
    return out


def typescript(samples, baseline):
    """app/lib/drift-solve.ts on the same samples; node runs it as it stands."""
    module = (ROOT / "app" / "lib" / "drift-solve.ts").as_uri()
    code = (f"import {{ solveDrift, DRIFT_PARAMETERS }} from {json.dumps(module)};"
            "let text = ''; for await (const part of process.stdin) text += part;"
            "const { samples, baselineMm } = JSON.parse(text);"
            "console.log(JSON.stringify({ names: DRIFT_PARAMETERS, ...solveDrift(samples, { baselineMm }) }));")
    node = os.environ.get("NODE", "/opt/homebrew/bin/node")
    done = subprocess.run([node, "--input-type=module", "-e", code], input=json.dumps({"samples": samples, "baselineMm": baseline}),
                          capture_output=True, text=True)
    if done.returncode:
        raise SystemExit(done.stderr)
    return json.loads(done.stdout)


def compare(features, rig):
    """One drift from all features by both solvers, and how far apart they are."""
    oracle = dsc.rigid_solution(features, rig)
    ours = typescript(dsc.samples_of(features), rig.baseline)
    rows = {}
    for i, name in enumerate(oracle["names"]):
        p = ours["parameters"][name]
        rows[name] = {"oracle": oracle["theta"][i], "typescript": p["value"], "sigma": math.sqrt(oracle["cov"][i][i]),
                      "verdict": oracle["verdict"][name], "agree": abs(p["value"] - oracle["theta"][i]) < TOLERANCE and p["verdict"] == oracle["verdict"][name]}
    return {"parameters": rows, "features": len(features), "inliers": float(np.mean(oracle["inliers"])), "faults": oracle["faults"],
            "agree": all(r["agree"] for r in rows.values())}


def located(frame):
    """The app's rule: found, and nowhere else as well."""
    return frame.get("ncc", 1) >= 0.5 and frame.get("ncc", 1) - frame.get("second", 0) >= 0.05


def spread(places):
    """Per-axis standard deviation of repeated looks, rad."""
    return np.std(np.array(places), axis=0, ddof=1).tolist() if len(places) > 1 else None


def analyse(shots, rig, measure=None):
    """Repeatability from where each frame lies in the wide view, and the drift by both solvers."""
    ghost = None if measure else ghosts(shots)
    repeated = None if measure else repeats(shots, rig, ghost)
    measure = measure or (lambda shot, pose: dsc.measure(read_shot(shot, ghost), rig, pose))
    place, features = {}, []
    for pose, shot in enumerate(shots):
        m = measure(shot, pose)
        if not all(located(f) for f in m["frame"].values()):
            continue
        # The model's own angle taken out: what is left is the mirror and the match.
        place[shot["name"]] = {e: (np.array(f["px"]) - rig.center) / rig.focal - np.tan(shot["model"][e]) for e, f in m["frame"].items()}
        if not shot["name"].startswith("centre"):
            features += m["features"]
    report = {"shots": len(shots), "repeats": repeated, "found": {e: sum(e in p for p in place.values()) for e in EYES}, "returns_sigma": {}, "reversal_rms": {}}
    for e in EYES:
        report["returns_sigma"][e] = spread([p[e] for n, p in place.items() if n.startswith("centre") and e in p])
        pairs = [p[e] - place[n.replace("forward", "reverse")][e] for n, p in place.items()
                 if n.startswith("forward") and e in p and e in place.get(n.replace("forward", "reverse"), {})]
        report["reversal_rms"][e] = np.sqrt(np.mean(np.square(pairs), axis=0)).tolist() if pairs else None
    report["solution"] = compare(features, rig) if features else None
    return report


def show(report):
    pair = lambda v: "not measured" if v is None else f"x {v[0] * 1e3:.3f}  y {v[1] * 1e3:.3f} mrad"
    print(f"{report['shots']} shots, found L {report['found']['L']} R {report['found']['R']}")
    print("mirror repeatability (the solver assumes 0.3 mrad)")
    for e in EYES:
        print(f"  {e}  returns to centre, sigma  {pair(report['returns_sigma'][e])}")
        print(f"  {e}  forward against reverse, rms  {pair(report['reversal_rms'][e])}")
    for e in EYES if report["repeats"] else ():
        back, turned = (np.array(list(report["repeats"][e][k].values())) for k in ("returns", "reversal"))
        print(f"  {e}  fovea on fovea: returns sigma  {pair(spread(back))}  of {len(back)}, {report['repeats'][e]['tiles']} tiles")
        if len(turned):
            print(f"  {e}  forward against reverse, rms  {pair(np.sqrt(np.mean(turned ** 2, axis=0)))}  of {len(turned)}")
    s = report["solution"]
    if not s:
        return print("no matches: nothing to solve")
    print(f"drift from {s['features']} features, {s['inliers']:.0%} inliers{', ' + ', '.join(s['faults']) if s['faults'] else ''}")
    for name, r in s["parameters"].items():
        print(f"  {name:9s}{r['oracle'] * 1e3:+8.3f} +- {r['sigma'] * 1e3:.3f} mrad  {r['verdict']:6s}  typescript {r['typescript'] * 1e3:+8.3f}")
    print("both solvers agree" if s["agree"] else f"THE SOLVERS DISAGREE by more than {TOLERANCE} rad")


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--store", default=dsc.STORE)
    sub = p.add_subparsers(dest="mode", required=True)
    for mode in ("run", "record"):
        r = sub.add_parser(mode)
        r.add_argument("--connection", default=CONNECTION, help="the running app's agent-connection.json")
        r.add_argument("--depth", type=float, default=4.0, help="metres to the scene; both eyes meet there")
        r.add_argument("--rest", type=float, default=REST, help="seconds to stand still before a shot: more than two exposures")
        r.add_argument("--range", type=float, nargs=2, default=(0.13, 0.11), metavar=("X", "Y"), help="half spans, rad")
    sub.add_parser("analyse").add_argument("dir")
    args = p.parse_args()

    if args.mode == "analyse":
        shots = json.load(open(os.path.join(args.dir, "session.json")))["shots"]
        rig = dsc.load_rig(args.store)
    else:
        out = os.environ.get("FOVEACAM_TEST_OUTPUT")
        if not out:
            raise SystemExit("Run it through scripts/rig-artifacts.py.")
        rig, volts = angle_to_volts(args.store)
        shots = record(App(args.connection), out, rig, volts, args.depth * 1000, args.range, args.rest)
        if args.mode == "record":
            return print(f"{len(shots)} shots")
    report = analyse(shots, rig)
    show(report)
    if report["solution"] and not report["solution"]["agree"]:
        sys.exit(1)


if __name__ == "__main__":
    main()
