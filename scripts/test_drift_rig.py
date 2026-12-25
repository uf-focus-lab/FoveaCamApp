#!/usr/bin/env python3
"""python3 scripts/test_drift_rig.py — a simulated set, no app, no rig."""
import importlib.util
import json
import math
import pathlib
import sys
import tempfile
import unittest

import numpy as np

spec = importlib.util.spec_from_file_location("drift_rig", pathlib.Path(__file__).with_name("drift-rig.py"))
rig_script = sys.modules["drift_rig"] = importlib.util.module_from_spec(spec)
spec.loader.exec_module(rig_script)
dsc = rig_script.dsc
RIG = dsc.Rig()


class FakeApp:
    def __init__(self):
        self.at, self.moves, self.released = None, [], False

    def aim(self, angles, rest=0):
        self.moves.append(angles)
        return {e: {"x": angles[e][0], "y": angles[e][1]} for e in dsc.EYES}

    def call(self, command, argument):
        assert command == "quickCapture"
        return argument["path"] + "-saved"

    def release(self):
        self.released = True


class DriftRig(unittest.TestCase):
    def test_the_plan_is_a_grid_both_ways_and_ten_returns(self):
        steps = rig_script.plan(0.13, 0.11)
        names = [n for n, _ in steps if n]
        self.assertEqual(len(names), 25 + 25 + 10)
        self.assertEqual(len(set(names)), 60)
        self.assertEqual([n.split("-")[1] for n in names[:25]], [n.split("-")[1] for n in names[25:50]][::-1])
        where = dict((n, g) for n, g in steps if n)
        self.assertEqual(where["forward-04"], where["reverse-04"])
        for i, (name, _) in enumerate(steps):
            if name and name.startswith("centre"):
                self.assertIsNone(steps[i - 1][0])

    def test_a_shot_records_command_volts_and_model_and_the_eyes_are_released(self):
        with tempfile.TemporaryDirectory() as out:
            app = FakeApp()
            shots = rig_script.record(app, out, RIG, lambda eye, a: np.array(a) * 1000, 4000, (0.1, 0.08))
            self.assertEqual(json.loads((pathlib.Path(out) / "session.json").read_text())["shots"], shots)
        self.assertTrue(app.released)
        self.assertEqual(len(shots), 60)
        first = shots[0]
        self.assertTrue(first["path"].endswith("forward-00-saved"))
        self.assertAlmostEqual(first["volts"]["L"][0], first["command"]["L"][0] * 1000)
        self.assertAlmostEqual(math.tan(first["command"]["L"][0]) - math.tan(first["command"]["R"][0]), 200 / 4000)

    def test_both_solvers_agree_and_the_spread_is_found(self):
        rng = np.random.default_rng(5)
        drift = dsc.random_drift(rng, zoom=0)
        for e in drift:
            drift[e][2] = drift[e][3]
        features, _ = dsc.scene(rng, RIG, drift, poses=50, per_pose=6)
        by_pose = {p: [f for f in features if f.pose == p] for p in range(50)}
        shots = [{"name": n, "model": {e: [g[0], g[1]] for e in dsc.EYES}} for n, g in rig_script.plan(0.13, 0.11) if n]

        def measure(shot, pose):
            px = lambda: (np.tan(shot["model"]["L"]) + rng.normal(0, 0.2e-3, 2)) * RIG.focal + RIG.center
            return {"frame": {e: {"px": px()} for e in dsc.EYES}, "features": by_pose.get(pose, [])}

        report = rig_script.analyse(shots, RIG, measure)
        self.assertTrue(report["solution"]["agree"], report["solution"])
        self.assertEqual(report["solution"]["features"], 300)
        self.assertEqual(report["found"], {"L": 60, "R": 60})
        for e in dsc.EYES:
            for v in report["returns_sigma"][e]:
                self.assertTrue(0.08e-3 < v < 0.4e-3, v)
            for v in report["reversal_rms"][e]:
                self.assertTrue(0.18e-3 < v < 0.42e-3, v)
        rig_script.show(report)

    def test_nothing_found_is_reported_not_solved(self):
        shots = [{"name": "forward-00", "model": {e: [0, 0] for e in dsc.EYES}}]
        report = rig_script.analyse(shots, RIG, lambda *_: {"frame": {}, "features": []})
        self.assertIsNone(report["solution"])
        self.assertIsNone(report["returns_sigma"]["L"])


if __name__ == "__main__":
    unittest.main()
