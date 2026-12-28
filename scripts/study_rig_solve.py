#!/usr/bin/env python3
"""python3 scripts/study_rig_solve.py — solves of whole synthetic captures, about five minutes. For a change of rig-solve.py."""
import json
import math
import unittest
from dataclasses import replace

import numpy as np

from test_rig_solve import HERE, SMALL, rs

# Unknowns the data pins or nearly pins, whose errors must follow their sigmas.
FREE = [n for n in rs.TOLERANCE if n not in ("wide.k2",)]


def scores(r, truth, names):
    return np.array([(r.value(n) - truth["x"][r.model.at[n]]) / r.sigma(n) for n in names])


class Recovery(unittest.TestCase):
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
