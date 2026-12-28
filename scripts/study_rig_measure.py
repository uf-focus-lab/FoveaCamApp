#!/usr/bin/env python3
"""python3 scripts/study_rig_measure.py — whole mirror and platform runs on simulated pictures, about a minute. For a change of rig-measure.py."""
import math
import unittest

import numpy as np

import test_rig_measure
from test_rig_measure import FakeApp, measure


class Runs(test_rig_measure.OnFakeApp):
    def test_mirrors_give_their_spread_and_their_dependence_on_the_side(self):
        app = FakeApp(lag=0.1e-3, noise=0.05e-3)
        report = self.run_with(app, measure.run_mirror, "mirror", "--returns", "8", "--range", "0.06", "0.06")
        self.assertEqual(len(report["poses"]), 18)
        self.assertEqual({r["found"] for r in report["poses"]}, {8})
        repeat = np.sqrt(np.mean(np.square([r["repeat"] for r in report["poses"]]), axis=0))
        np.testing.assert_allclose(repeat, 0.05e-3, rtol=0.25)
        # Coming from +x the mirror stops on the + side by the lag, from -x on the other.
        np.testing.assert_allclose(np.mean([r["hysteresis"] for r in report["poses"]], axis=0), 0.2e-3, atol=0.03e-3)
        self.assertEqual((app.log[0], app.log[-1]), ("on", "off"))
        measure.show_mirror(report)

    def test_the_platform_gives_dead_zone_and_microstep_error(self):
        def error(way, at):
            return -way * 0.15e-3 + 0.2e-3 * math.sin(2 * math.pi * at / measure.FULL_STEP)
        app = FakeApp(platform_error=error)
        report = self.run_with(app, measure.run_platform, "platform", "--returns", "3")
        self.assertEqual(len(report["returns"]), 8)
        for r in report["returns"]:
            self.assertLess(r["one_side"], 0.01e-3)
            self.assertAlmostEqual(r["gap"], 0.3e-3, delta=0.01e-3)
        self.assertEqual([r["axis"] for r in report["sweep"]], ["pan", "tilt"])
        for r in report["sweep"]:
            self.assertAlmostEqual(r["harmonics"]["0.3"], 0.2e-3, delta=0.02e-3)
            self.assertLess(max(r["harmonics"]["0.15"], r["harmonics"]["1.2"]), 0.02e-3)
            self.assertAlmostEqual(r["gap"], -0.3e-3, delta=0.02e-3)
            self.assertAlmostEqual(r["scale"], 1, delta=0.01)
        self.assertEqual(app.log[-1], "off")
        measure.show_platform(report)

if __name__ == "__main__":
    unittest.main()
