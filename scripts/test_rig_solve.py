#!/usr/bin/env python3
"""python3 scripts/test_rig_solve.py — synthetic captures only; about five minutes."""
import importlib.util
import json
import math
import pathlib
import sys
import unittest
from dataclasses import replace

import numpy as np

HERE = pathlib.Path(__file__).parent


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, HERE / file)
    module = sys.modules[name] = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
    return module


rs, pc = load("rig_solve", "rig-solve.py"), load("platform_cal", "platform-calibration-observability.py")
SMALL = dict(grid=4, wide_dots=120, fovea_dots=20)
# Unknowns the data pins or nearly pins, whose errors must follow their sigmas.
FREE = [n for n in rs.TOLERANCE if n not in ("wide.k2",)]


def scores(r, truth, names):
    return np.array([(r.value(n) - truth["x"][r.model.at[n]]) / r.sigma(n) for n in names])


class Model(unittest.TestCase):
    def test_every_derivative(self):
        capture, truth = rs.synthesize(rs.Scene(grid=2, visits=2, wide_dots=20, fovea_dots=8), 0)
        model, x = rs.Model(2, capture.half), truth["x"]
        for f in [next(f for f in capture.frames if f.camera == c and f.placement == k) for c, k in (("C", 0), ("L", 0), ("R", 1))]:
            f.radius = 0.0                                             # the dot shift is a constant to the derivatives
            pose, visit = truth["poses"][f.pose] + 0.01, np.array([3e-3, -2e-3])
            _, J, Jp, Jv = model.project(x, f, pose, visit)

            def compare(got, at, h):
                want = (at(h) - at(-h)) / (2 * h)
                self.assertLess(np.abs(got - want).max(), 1e-6 * max(np.abs(want).max(), 1), (f.camera, h))
            moved = lambda v, i, h: v + h * np.eye(len(v))[i]
            for i, c in enumerate(model.columns(f)):
                compare(J[:, :, i], lambda h: model.project(moved(x, c, h), f, pose, visit, False), 1e-5 if abs(x[c]) < 10 else 1e-2)
            for i in range(6):
                compare(Jp[:, :, i], lambda h: model.project(x, f, moved(pose, i, h), visit, False), 1e-6 if i < 3 else 1e-2)
            for i in range(2 if f.camera != "C" else 0):
                compare(Jv[:, :, i], lambda h: model.project(x, f, pose, moved(visit, i, h), False), 1e-6)

    def test_the_observability_study_projects_the_same_pixels(self):
        P = pc.Params(((3000.0, 0.1),)); other = P.x.copy(); rng = np.random.default_rng(3)
        value = {"wide.fx": 3210, "wide.fy": 3210, "wide.p1": 2e-4, "wide.p2": -3e-4, "axis.nonorth": 3e-3, "disp0.tx": 12, "warp1": 0.2, "warp3": -0.1,
                 **{f"{e}.{n}": rng.normal() * s for e in "LR" for n, s in (("rx", 3e-3), ("ry", 3e-3), ("ex", 1), ("ey", 1), ("s", 0.5), ("k1", 0.5), ("gx3", 1e-3), ("gy5", 1e-3))}}
        for n, v in value.items():
            other[P.at[n]] = v
        g = lambda n: other[P.at[n]]
        model = rs.Model(1, tuple(d / 2 for d in pc.DISPLAY)); x, _ = model.start()
        wide = np.array([g("wide.t" + k) for k in "xyz"])
        new = {"wide.f": 3210, **{f"wide.{n}": g(f"wide.{n}") for n in ("cx", "cy", "k1", "k2", "p1", "p2")}, **{f"warp{m}": g(f"warp{m}") for m in range(7)},
               "pan.x": 0, "pan.z": 0, "pan.qx": -wide[0], "pan.qz": -wide[2], "tilt.y": math.tan(g("axis.nonorth")), "tilt.z": 0, "tilt.qy": -wide[1] + wide[0] * math.tan(g("axis.nonorth")), "tilt.qz": g("axis.a") - wide[2]}
        for e, sign in (("L", 1), ("R", -1)):
            new.update({f"{e}.{n}": v - w for n, v, w in zip("xyz", [g(f"{e}.t{k}") for k in "xyz"], wide)})
            r = rs.rotation_vector(pc.euler([g(f"{e}.r{k}") for k in "xyz"]))
            new.update({f"{e}.{n}": v for n, v in zip(("rx", "ry", "rz"), r)})
            new.update({f"{e}.{a}": g(f"{e}.{b}") for a, b in (("f", "f"), ("k", "k1"), ("d", "d"), ("ex", "ex"), ("ey", "ey"), ("s", "s"), ("incidence", "incidence"), ("fold", "fold"))})
            new.update({f"{e}.T{a}{m}": sign * g(f"{e}.g{a}{m}") for a in "xy" for m in range(9)})
        R0 = pc.euler([g(f"disp0.r{k}") for k in "xyz"]); t0 = np.array([g(f"disp0.t{k}") for k in "xyz"]) - wide
        new.update({f"target0.{n}": v for n, v in zip(("rx", "ry", "rz", "x", "y", "z"), [*rs.rotation_vector(R0), *t0])})
        for n, v in new.items():
            x[model.at[n]] = v
        points = np.array([[0.0, 0], [-60, 40], [30, -50]])
        for camera, volts in (("C", (0, 0)), ("L", (60, -40)), ("R", (-50, 70))):
            platform, volts = np.array([0.06, -0.04]), np.array(volts, float)
            theirs = pc.project(P, other, pc.Frames(camera, 0, points, np.tile(platform, (3, 1)), np.tile(volts, (3, 1)), None, None))
            ours = model.project(x, rs.Frame(camera, 0, 0, platform, points, None, None, volts, 0), np.zeros(6), np.zeros(2), False)
            np.testing.assert_allclose(ours, theirs, atol=1e-6)

    def test_a_dots_shift_is_the_center_of_its_image(self):
        td = load("target_detect_2", "target-detect.py")
        layout = td.fixture_layouts()[1500]; view = td.look_at(layout, 3200.0, 1500, yaw=0.5)
        model = rs.Model(1, layout.mm([layout.width, layout.height])); x, _ = model.start(); g = lambda n, v: x.__setitem__(model.at[n], v)
        for n, v in {"wide.k1": 0, "wide.cx": view.center[0], "wide.cy": view.center[1], "target0.ry": 0.5, "target0.z": 1500}.items():
            g(n, v)
        for n in ("pan.qz", "tilt.qz"):
            g(n, 0)
        f = rs.Frame("C", 0, 0, np.zeros(2), layout.mm(layout.uv), None, None, radius=20.0)
        np.testing.assert_allclose(model.project(x, f, np.zeros(6), None, False), td.disc_center(view.H, layout.uv, 20.0 / layout.pitchMm), atol=2e-4)


class Recovery(unittest.TestCase):
    def test_no_noise_gives_the_truth(self):
        scene = rs.Scene(**SMALL, noise=0.0)
        capture, truth = rs.synthesize(scene, 2)
        model = rs.Model(2, capture.half); x, sigma = model.start()
        for f in capture.frames:                                      # exact pixels, so the truth is the minimum of the dots alone
            f.sigma = np.full(len(f.points), 0.02)
            f.seen = model.project(truth["x"], f, np.zeros(6), np.zeros(2) if f.visit >= 0 else None, False)
        x = truth["x"].copy()
        problem = rs.Problem(model, capture, (x.copy(), sigma), rs.POSE_SIGMA)
        poses, visits = problem.zero()
        start = x + 0.3 * np.array([rs.SPREAD.get(n, 1e-3 if n[-2] == "r" else 3) for n in model.names]) * np.random.default_rng(0).normal(size=len(x))
        found, _, _, good = problem.settle(start, poses, visits, np.ones(len(x), bool))
        found, _, _, good = problem.fit(found, poses, visits, np.ones(len(x), bool))
        self.assertTrue(good)
        scale = np.maximum(np.abs(x), [rs.SPREAD.get(n, 1) for n in model.names])
        self.assertLess(np.max(np.abs(found - x) / scale), 1e-6)

    def test_errors_follow_the_sigmas(self):
        everything = []
        for seed in range(6):
            for name in ("A: 1.5 m and 3 m", "B: 3 m"):
                capture, truth = rs.synthesize(replace(rs.SCENARIOS[name], **SMALL), 10 + seed)
                r = rs.solve(capture, hold_out=False)
                self.assertEqual(r.faults, [] if name[0] == "A" else ["single_depth"])
                everything.append(scores(r, truth, FREE))
        z = np.concatenate(everything)
        self.assertLess(np.abs(z).max(), 5)
        self.assertAlmostEqual(math.sqrt(np.mean(z**2)), 1, delta=0.15)

    def test_todays_markers_admit_what_they_cannot_see(self):
        capture, truth = rs.synthesize(replace(rs.SCENARIOS["C: today's markers, 3 m"], grid=5), 4)
        r = rs.solve(capture)
        self.assertEqual(r.faults, ["single_depth", "markers_only"])
        for n in ("wide.f", "L.z", "R.z", "L.d", "L.f"):
            self.assertEqual(r.verdicts[n], "unobservable", n)
        self.assertLess(np.abs(scores(r, truth, FREE)).max(), 5)

    def test_a_previous_record_holds_what_the_markers_leave_loose(self):
        before = rs.solve(rs.synthesize(rs.Scene(**SMALL), 5)[0])
        capture, truth = rs.synthesize(replace(rs.SCENARIOS["C: today's markers, 3 m"], grid=5), 5)
        r = rs.solve(capture, previous=before)
        self.assertEqual(r.verdicts["L.d"], "unobservable")            # still what this capture alone could say
        self.assertLessEqual(r.sigma("L.d"), before.sigma("L.d") * 1.001)
        self.assertLess(abs(r.value("wide.f") - before.value("wide.f")), 3 * before.sigma("wide.f"))

    def test_wrong_dots_wrong_angles_and_lost_steps(self):
        scene = rs.Scene(**{**SMALL, "wide_dots": 200, "fovea_dots": 40}, outliers=0.2, slips=2, angle_error=1e-3)
        capture, truth = rs.synthesize(scene, 6)
        r = rs.solve(capture, hold_out=False)
        self.assertEqual(r.faults, ["platform_slip"])
        self.assertEqual(r.slipped, truth["slipped"])
        self.assertLess(np.abs(scores(r, truth, FREE)).max(), 5)
        dropped = np.concatenate([np.isin(np.arange(len(f.points)), d) for f, d in zip(capture.frames, r.dropped)])
        far = np.concatenate([np.linalg.norm(f.seen - r.model.project(truth["x"], f, truth["poses"][f.pose], truth["visits"].get(f.visit), False), axis=1) for f in capture.frames])
        self.assertTrue(np.all(dropped[far > 1]))
        self.assertLess(np.mean(dropped[far < 0.15]), 0.001)

    def test_a_rig_turned_by_hand(self):
        capture, truth = rs.synthesize(rs.Scene(**SMALL, platform=False), 7)
        r = rs.solve(capture)
        self.assertEqual(r.faults, ["no_platform"])
        self.assertLess(np.abs(scores(r, truth, FREE)).max(), 5)
        self.assertNotIn("lever.x", r.verdicts)

    def test_a_wrong_pitch_is_repaired_by_the_baseline(self):
        scene = rs.Scene(**SMALL, scale="baseline", pitch_error=0.03)
        truth = rs.synthesize(scene, 8)[1]; b = rs.between(truth["x"], truth["model"])["baseline"]
        r = rs.solve(rs.synthesize(replace(scene, baseline_mm=b), 8)[0], hold_out=False)
        self.assertAlmostEqual(r.derived["baseline"][0], b, places=6)
        self.assertLess(r.derived["baseline"][1], 1e-6)
        self.assertLess(abs(r.value("target1.z") / truth["x"][r.model.at["target1.z"]] - 1), 0.01)
        self.assertLess(np.abs(scores(r, truth, ("wide.f", "wide.cx", "L.rx", "L.ry", "L.rz", "R.rx", "R.ry"))).max(), 5)
        self.assertIn("scale_assumed", rs.solve(rs.synthesize(replace(scene, scale="assumed"), 8)[0], hold_out=False).faults)

    def test_the_holdout_is_the_mirrors_own_error(self):
        capture, _ = rs.synthesize(rs.Scene(**{**SMALL, "grid": 5}), 9)
        h = rs.solve(capture).holdout
        self.assertGreater(h["poses"], 3)
        self.assertLess(h["fovea_mrad"], 0.45)                         # 0.3 per axis and visit was injected
        self.assertLess(h["wide_px"], 0.08)


class WrongModel(unittest.TestCase):
    """A flaw the model lacks: named, or shown to do no harm, or known to stay hidden."""
    def run_with(self, seed=3, **flaw):
        capture, truth = rs.synthesize(rs.Scene(grid=5, wide_dots=200, fovea_dots=30, **flaw), seed)
        r = rs.solve(capture, hold_out=False)
        return r, rs.end_to_end(r, truth), {n: abs(r.value(n) - truth["x"][r.model.at[n]]) / t for n, t in rs.TOLERANCE.items()}

    def assert_honest(self, r, off):
        self.assertEqual([n for n, tolerances in off.items() if r.verdicts[n] == "pinned" and tolerances > 1.5], [])

    def test_a_rig_like_the_model_raises_nothing(self):
        for seed in range(5):
            r, mrad, off = self.run_with(seed)
            self.assertEqual(r.faults, [])
            self.assertLess(max(mrad), 0.04)
            self.assert_honest(r, off)

    def test_a_rippled_panel_shows_on_the_panel(self):
        r, _, off = self.run_with(ripple=0.2)
        self.assertIn("panel_shape", r.faults); self.assertNotIn("lens_shape", r.faults)
        self.assert_honest(r, off)

    def test_a_lens_wave_shows_on_the_sensor(self):
        r, _, off = self.run_with(wave=0.2)
        self.assertIn("lens_shape", r.faults); self.assertIn("halves_disagree", r.faults)
        self.assertFalse([n for n, v in r.verdicts.items() if n.startswith("wide.") and v == "pinned"])
        self.assert_honest(r, off)

    def test_a_drifting_mirror_gain_shows_in_time(self):
        for warming in (3e-3, 1e-2):
            r, _, off = self.run_with(warming=warming)
            self.assertIn("mirror_drift", r.faults)
            self.assertFalse([n for n, v in r.verdicts.items() if ".T" in n and v == "pinned"])
            self.assert_honest(r, off)

    def test_steering_no_cubic_follows(self):
        r, _, _ = self.run_with(steering=0.2e-3)
        self.assertIn("mirror_shape", r.faults)

    def test_backlash_between_rows_is_named_and_harmless(self):
        r, mrad, off = self.run_with(backlash=1.2e-3)
        self.assertIn("platform_backlash", r.faults)
        self.assertAlmostEqual(r.checks["backlash"][0], 1.2e-3, delta=0.4e-3)
        self.assertLess(max(mrad), 0.04)
        self.assert_honest(r, off)

    def test_mirror_axes_off_square_are_absorbed(self):
        r, mrad, _ = self.run_with(skew=0.02)
        self.assertEqual(r.faults, [])
        self.assertLess(max(mrad), 0.04)

    def test_one_sided_bloom_stays_hidden(self):
        """Nothing in a capture shows it: the lens center takes it. Only a second exposure would."""
        r, mrad, _ = self.run_with(bloom=0.1)
        self.assertEqual(r.faults, [])
        self.assertGreater(min(mrad), 0.05)


class Records(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.r = rs.solve(rs.synthesize(rs.Scene(**SMALL), 1)[0])
        cls.records = rs.to_records(cls.r)

    def test_the_kernel_hits_the_working_depth(self):
        for e in "LR":
            error = self.records["error"][e]
            self.assertLess(error["pointing_mrad"]["3000"]["max"], 0.15)
            self.assertLess(error["v2a_mrad"]["max"], 0.15)
            self.assertLess(error["a2h_px"]["max"], 2)
            self.assertGreater(error["pointing_mrad"]["1500"]["rms"], error["pointing_mrad"]["3000"]["rms"])

    def test_the_homography_puts_a_point_where_the_wide_camera_sees_it(self):
        z, camera, rng = 3000.0, self.records["camera"], np.random.default_rng(0)
        for e in "LR":
            s = self.records["steering"][e]; aim = rs.Aim(self.r.model, self.r.x, e); unit = camera["fx"] * s["magnification"]
            for v in rng.uniform(-100, 100, (5, 2)):
                own = (rs.record_cubic([v]) @ np.array(s["v2a"]).T)[0]
                H = (rs.record_quadratic([own]) @ np.array(s["a2h"]).T)[0].reshape(3, 3)
                at = lambda p: (lambda q: q[:2] / q[2])(H @ [*p, 1])
                pixel = rng.uniform(0, 1, 2) * rs.SIZE
                X = aim.hit(v, z, [pixel])[0]
                # tangent offsets add to the own angle, as in app/lib/fovea-angle.ts
                tangent = np.tan(own) + (at(pixel) - at(rs.CENTER)) / unit
                side = 1 if e == "L" else -1
                np.testing.assert_allclose(tangent, [(X[0] + side * self.records["rig"]["baseline_mm"] / 2) / z, X[1] / z], atol=6e-5)


class Golden(unittest.TestCase):
    def test_the_fixture_is_this_solver(self):
        stored = json.loads((HERE.parent / "app/test/fixtures/rig-solve.json").read_text())["cases"]
        self.assertEqual([c["name"] for c in stored], list(rs.GOLDEN))
        for case in stored:
            r = rs.solve(rs.expanded(case["capture"]))
            self.assertLess(np.max(np.abs(r.x - case["oracle"]["x"])), 1e-8)
            np.testing.assert_allclose(np.sqrt(np.clip(np.diag(r.cov), 0, None)), case["oracle"]["sigma"], rtol=1e-6)
            self.assertEqual((r.verdicts, r.faults, r.slipped), (case["oracle"]["verdicts"], case["oracle"]["faults"], case["oracle"]["slipped"]))


if __name__ == "__main__":
    unittest.main()
