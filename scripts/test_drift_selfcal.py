#!/usr/bin/env python3
"""python3 scripts/test_drift_selfcal.py — nominal geometry, no store, no rig."""
import importlib.util
import math
import pathlib
import sys
import unittest

import numpy as np

spec = importlib.util.spec_from_file_location("drift_selfcal", pathlib.Path(__file__).with_name("drift-selfcal.py"))
dsc = sys.modules["drift_selfcal"] = importlib.util.module_from_spec(spec)
spec.loader.exec_module(dsc)

RIG = dsc.Rig()


def run(seed, free=dsc.PER_EYE, **options):
    rng = np.random.default_rng(seed)
    drift = dsc.random_drift(rng)
    features, good = dsc.scene(rng, RIG, drift, **options)
    result = dsc.solve(features, RIG, free=free)
    return result, result.theta - dsc.truth_vector(drift, free), result.sigmas, good, features


class DriftSelfCalibration(unittest.TestCase):
    def test_recovers_all_but_vergence_at_any_depth(self):
        for depth in ((500, 20000), (2000, 4000), (5000, 200000)):
            for seed in range(8):
                r, error, sigma, _, _ = run(seed, depth=depth)
                ok = np.array([n != "vergence" for n in r.names])
                self.assertTrue(np.all(np.abs(error[ok]) < 4.5 * sigma[ok]), (depth, seed, error / sigma))
                self.assertEqual({n for n, v in r.verdict.items() if v == "weak"}, {"vergence"})
                self.assertEqual(r.faults, [])

    def test_a_vergence_offset_is_hidden_in_depth(self):
        noise = dsc.Noise(pose=1e-9, wide=1e-9, fovea=1e-9)
        offset = {"L": np.array([5e-4, 0, 0, 0, 0]), "R": np.array([-5e-4, 0, 0, 0, 0])}
        features, _ = dsc.scene(np.random.default_rng(3), RIG, offset, noise=noise, extent=(0.01, 0.01))
        r = dsc.solve(features, RIG)
        self.assertEqual(r.verdict["vergence"], "weak")
        self.assertGreater(1e-3 - r.value("vergence"), 0.9e-3)   # invisible: the residuals are zero without it
        self.assertLess(np.nanmax(np.abs(r.residuals)), 5e-6)

    def test_one_known_range_measures_vergence(self):
        for seed in range(8):
            r, error, *_ = run(seed, depth=(2000, 10000), known={12: 10.0})
            noise = math.sqrt(r.cov[1, 1])
            self.assertLess(noise, 0.6e-3)
            self.assertLess(abs(error[1]), 4 * noise)

    def test_known_ranges_at_five_poses_pin_vergence(self):
        r, *_ = run(0, depth=(4900, 5100), known={k: 10.0 for k in (6, 8, 12, 16, 18)})
        self.assertEqual(r.verdict["vergence"], "pinned")

    def test_a_third_of_wrong_matches_is_rejected(self):
        for seed in range(8):
            r, error, sigma, good, _ = run(seed, bad=0.3)
            ok = np.array([n != "vergence" for n in r.names])
            self.assertTrue(np.all(np.abs(error[ok]) < 5 * sigma[ok]), (seed, error / sigma))
            self.assertGreater((r.inliers == good).mean(), 0.93)

    def test_unrelated_matches_raise_faults(self):
        r, *_ = run(0, bad=1.0)
        self.assertIn("matches_disagree", r.faults)

    def test_one_pose_cannot_pin_pointing(self):
        r, *_ = run(0, poses=1, per_pose=20)
        self.assertEqual(r.verdict["y_L"], "weak")
        self.assertIn("drift_unobservable", r.faults)

    def test_depth_free_equations_lose_nothing(self):
        *_, features = run(1)
        noise = dsc.Noise()
        r = dsc.solve(features, RIG, noise, prior=1.0)
        full = dsc.bundle_sigma(features, RIG, noise)
        for i, name in enumerate(r.names):
            self.assertAlmostEqual(math.sqrt(r.cov[i, i] / r.excess) / full[name], 1, delta=0.03, msg=name)

    def test_a_smooth_steering_error_gives_the_rolls_honest_sigmas(self):
        z, plain = [], []
        for seed in range(40):
            rng = np.random.default_rng(seed)
            drift = {e: np.r_[rng.uniform(-5e-3, 5e-3, 2), [rng.uniform(-10e-3, 10e-3)] * 2, 0] for e in dsc.EYES}
            features, _ = dsc.scene(rng, RIG, drift, per_pose=8, noise=dsc.Noise(pose=1e-6))
            for e in dsc.EYES:      # 0.4 mrad rms per axis, waves about as long as the field is wide
                k, phase, size = rng.normal(0, 10, (2, 40, 2)), rng.uniform(0, 2 * np.pi, (2, 40)), rng.normal(0, 0.4e-3 / math.sqrt(20), (2, 40))
                for f in features:
                    f.q[e] = f.q[e] - np.sum(size * np.cos(k @ f.a[e] + phase), axis=1)
            r = dsc.solve(features, RIG, free=dsc.RIGID, bound={"zoom": math.inf})
            for e in dsc.EYES:
                i = r.names.index(f"turn_{e}")
                error = abs(r.theta[i] - drift[e][2])
                z.append(error / r.sigmas[i])
                plain.append(error / math.sqrt(r.cov[i, i] / r.excess))
        self.assertGreater(np.mean(np.array(z) < 2), 0.9)
        self.assertLess(np.mean(np.array(plain) < 2), 0.85)

    def test_an_off_line_camera_does_not_break_the_gauge(self):
        *_, features = run(1)
        flat, high = (dsc.bundle_sigma(features, RIG, dsc.Noise(), height=h)["vergence"] for h in (0, 20))
        self.assertGreater(high, 0.9 * flat)

    def test_images_give_the_drift(self):
        try:
            import cv2
        except ImportError:
            self.skipTest("no cv2")
        rng = np.random.default_rng(5)
        zoom, shape = 9, (1080, 1440)
        world = sum(cv2.resize(rng.normal(size=(2700 // n, 3240 // n)).astype(np.float32), (3240, 2700),
                               interpolation=cv2.INTER_CUBIC) for n in (10, 27, 60)) * 20 + 128
        wide = np.full(shape, 128, np.float32)
        small = cv2.resize(world, (360, 300), interpolation=cv2.INTER_AREA)
        wide[400:700, 500:860] = small
        depth, roll, dy = 6000.0, {"L": 6e-3, "R": -4e-3}, {"L": 1.5e-3, "R": -1e-3}
        images, angle = {}, {}
        for e in dsc.EYES:
            shift = dsc.SIGN[e] * RIG.baseline / 2 / depth
            look = (np.array([679.5, 549.5]) - RIG.center) / RIG.focal
            c, s = np.cos(roll[e]), np.sin(roll[e])
            J = np.array([[c, -s], [s, c]])
            M = np.c_[J, np.array([1619.5, 1349.5]) - J @ [719.5, 539.5]]
            images[e] = cv2.warpAffine(world, np.float32(M), shape[::-1], flags=cv2.INTER_LINEAR | cv2.WARP_INVERSE_MAP)
            angle[e] = np.arctan(look + [shift, 0]) - [0, dy[e]]
        m = dsc.measure({**images, "wide": wide, "angle": angle, "warped": True}, RIG)
        r = dsc.solve(m["features"], RIG, free=("x", "y", "roll", "zoom"))
        self.assertGreater(sum(len(f.a) == 2 for f in m["features"]), 10)
        for e in dsc.EYES:
            self.assertAlmostEqual(r.value(f"y_{e}"), dy[e], delta=0.1e-3)
            self.assertAlmostEqual(r.value(f"roll_{e}"), roll[e], delta=2e-3)
        self.assertAlmostEqual(r.value("gaze"), 0, delta=0.1e-3)


if __name__ == "__main__":
    unittest.main()
