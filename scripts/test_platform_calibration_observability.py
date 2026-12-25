#!/usr/bin/env python3
"""python3 scripts/test_platform_calibration_observability.py — no store, no rig."""
import importlib.util
import pathlib
import sys
import unittest

import numpy as np

spec = importlib.util.spec_from_file_location("platform_cal", pathlib.Path(__file__).with_name("platform-calibration-observability.py"))
pc = sys.modules["platform_cal"] = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pc)


class PlatformCalibration(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.study = pc.Study(pc.Plan(displays=((3000.0, 0.8),), grid=(4, 4), visits=3, pitch=30.0), keep=True)

    def camera(self, volts, d=40.0):
        x = self.study.P.x.copy()
        x[self.study.P.at["L.d"]] = d
        R, C = pc.virtual_camera(lambda n: x[self.study.P.at[n]], "L", np.array(volts, float), np.zeros(2))
        return R, C, x[[self.study.P.at["L.t" + k] for k in "xyz"]]

    def test_the_gaze_passes_through_the_mirror_center_at_any_distance(self):
        for d in (10, 40, 300):
            for volts in ((0, 0), (150, 0), (-90, 120)):
                R, C, pivot = self.camera(volts, d)
                self.assertLess(np.linalg.norm(np.cross(pivot - C, R[:, 2])), 1e-9)
                self.assertAlmostEqual(np.linalg.norm(C - pivot), d)

    def test_the_image_turns_with_the_out_of_plane_tilt(self):
        R, _, _ = self.camera((0, 60))
        self.assertAlmostEqual(abs(np.arctan2(R[1, 0], R[0, 0]) / np.arcsin(R[1, 2])), 0.6, delta=0.01)

    def test_a_noisy_solve_errs_by_the_predicted_sigma(self):
        s, noise = self.study, pc.Noise()
        prior = sum(s.prior(noise).values())
        N = s.data(noise) + np.diag(prior)
        w = 1 / np.sqrt(np.diag(N))
        sigma = np.array(list(s.sigma(noise)[0].values()))
        structural = np.array([p in (None, "lever") for p in s.P.prior])
        errors = []
        for seed in range(4):
            rng = np.random.default_rng(seed)
            truth = rng.normal(size=len(prior)) / np.sqrt(prior)
            truth[:s.S][structural] = rng.normal(size=structural.sum()) * s.P.tol[structural]
            estimate = np.zeros(len(prior))

            def view(state, f):
                poses = state[s.S:s.S + 6 * s.poses].reshape(-1, 6)
                visits = state[s.S + 6 * s.poses:].reshape(-1, 2)
                return pc.project(s.P, s.P.x + state[:s.S], f, poses[f.pose], visits[f.visit] if f.camera != "C" else None)

            seen = [view(truth, f) + rng.normal(size=(len(f.dots), 2)) * noise.dot for f, _, _ in s.jacobians]
            for _ in range(8):
                g = -prior * estimate
                for z, (f, J, K) in zip(seen, s.jacobians):
                    r = (z - view(estimate, f)) / noise.dot**2
                    g[:s.S] += np.einsum("mks,mk->s", J, r)
                    for start, D in K:
                        for i in range(D.shape[2]):
                            np.add.at(g, start + i, np.einsum("mk,mk->m", D[:, :, i], r))
                estimate += w * np.linalg.solve(N * w[:, None] * w, w * g)
            errors.append(((estimate - truth)[:s.S] / sigma)[structural])
        errors = np.array(errors)
        self.assertLess(np.abs(errors).max(), 5)
        self.assertAlmostEqual(np.sqrt(np.mean(errors**2)), 1, delta=0.25)


if __name__ == "__main__":
    unittest.main()
