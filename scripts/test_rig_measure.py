#!/usr/bin/env python3
"""python3 scripts/test_rig_measure.py — simulated mirrors, platform and focus, no app, no rig."""
import contextlib
import importlib.util
import io
import math
import pathlib
import sys
import tempfile
import unittest

import cv2
import numpy as np

spec = importlib.util.spec_from_file_location("rig_measure", pathlib.Path(__file__).with_name("rig-measure.py"))
measure = sys.modules["rig_measure"] = importlib.util.module_from_spec(spec)
spec.loader.exec_module(measure)
dsc = measure.dsc
RIG = dsc.Rig(a2h={e: np.vstack([np.zeros((5, 9)), np.eye(3).ravel()]) for e in dsc.EYES})
RNG = np.random.default_rng(3)
W, H = RIG.size
SCENE = cv2.GaussianBlur(RNG.random((3 * H, 3 * W), np.float32), (0, 0), 4) * 4000


def view(x, y, blur=0.0):
    """The scene moved by (x, y) px, with sensor noise."""
    image = cv2.warpAffine(SCENE, np.float32([[1, 0, x - W], [0, 1, y - H]]), (W, H), flags=cv2.INTER_CUBIC)
    image = cv2.GaussianBlur(image, (0, 0), blur) if blur else image
    return image + RNG.normal(0, 4, image.shape).astype(np.float32)


class FakeApp:
    """Mirrors that stop short of a pose by `lag` of the way they came, and a platform that carries the view."""

    def __init__(self, lag=0.0, noise=0.0, platform_error=lambda way, at: 0.0):
        self.lag, self.noise, self.platform_error = lag, noise, platform_error
        self.at = {e: np.zeros(2) for e in dsc.EYES}
        self.axis, self.angle, self.turned = "pan", 0.0, 0.0
        self.log = []

    @contextlib.contextmanager
    def powered(self):
        self.log.append("on")
        try:
            yield self
        finally:
            self.log.append("off")

    def aim(self, angles, rest=0.0):
        for e in dsc.EYES:
            way = np.array(angles[e]) - self.at[e]
            self.at[e] = np.array(angles[e]) - np.clip(way * 1e3, -1, 1) * self.lag + RNG.normal(0, self.noise, 2)
        return angles

    def platform(self):
        return measure.Platform(self, "tri", {"moveTo", "limits", "stop"})

    def ask(self, _method, path, body=None):
        self.log.append(path)
        if path.endswith("limits"):
            return {"pan": [-20, 20], "tilt": [-20, 20]}
        if path.endswith("moveTo"):
            to = body["argument"]
            axis = "tilt" if to["tilt"] else "pan" if to["pan"] else self.axis
            way = np.sign(to[axis] - (self.angle if axis == self.axis else 0.0))
            self.axis, self.angle = axis, to[axis]
            self.turned = math.radians(to[axis]) + self.platform_error(way, to[axis])
        return None

    def shoot(self, _app, _out, _name, eyes=dsc.EYES):
        turn = np.array([self.turned, 0]) if self.axis == "pan" else np.array([0, -self.turned])
        frames = {}
        for e in eyes:
            near = np.round(self.at[e] / 0.02) * 0.02    # every pose looks at its own middle of the scene
            x, y = -(self.at[e] - near + turn) * RIG.fovea_focal
            frames[e] = view(x, y)
        return frames


class RigMeasure(unittest.TestCase):
    def setUp(self):
        self.real = measure.shoot

    def tearDown(self):
        measure.shoot = self.real

    def run_with(self, app, run, *argv):
        measure.shoot = app.shoot
        measure.time.sleep = lambda _s: None
        with tempfile.TemporaryDirectory() as out, contextlib.redirect_stderr(io.StringIO()):
            return run(app, out, RIG, measure.arguments(list(argv)))

    def test_a_shift_is_found_to_a_tenth_of_a_pixel(self):
        still = view(0, 0)
        for x, y in ((0.3, -0.4), (12.25, 7.5), (-301.7, 180.2)):
            np.testing.assert_allclose(measure.shift(still, view(x, y)), (x, y), atol=0.1)
        self.assertIsNone(measure.shift(still, RNG.normal(100, 5, still.shape).astype(np.float32)))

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

    def test_a_failed_move_stops_the_platform_and_switches_the_mirrors_off(self):
        app = FakeApp()
        app.shoot = lambda *_: (_ for _ in ()).throw(RuntimeError("camera lost"))
        with self.assertRaises(RuntimeError):
            self.run_with(app, measure.run_platform, "platform")
        self.assertEqual(app.log[-2:], ["commands/tri.stop", "off"])

    def test_no_platform_is_said_so(self):
        rig = measure.Rig.__new__(measure.Rig)
        rig.ask = lambda *_: [{"peer": "strip", "list": [{"name": "show"}]}]
        with self.assertRaisesRegex(SystemExit, "No platform"):
            rig.platform()

    def test_the_output_goes_off_when_a_run_fails(self):
        rig, sent = measure.Rig.__new__(measure.Rig), []
        rig.session = "instances/i/sessions/calibrate-drift"
        rig.ask = lambda _m, path, _b=None: sent.append(path.rsplit("/", 1)[1]) or {"telemetry": {"mirrorHalted": False}}
        with self.assertRaises(KeyboardInterrupt), rig.powered():
            raise KeyboardInterrupt
        self.assertEqual((sent[0], sent[-1]), ("enable", "disable"))
        self.assertIn("pidOverrideL", sent)

    def test_blur_is_the_edge_spread_whatever_the_contrast(self):
        board = np.kron(np.indices((9, 12)).sum(0) % 2, np.ones((120, 120)))[:H, :W].astype(np.float32)
        for sigma in (1.5, 3.0, 5.0):
            for contrast in (400, 3000):
                image = cv2.GaussianBlur(board * contrast, (0, 0), sigma) + RNG.normal(0, 2, board.shape).astype(np.float32)
                self.assertAlmostEqual(measure.blur(image), sigma, delta=0.15 * sigma + 0.1)
        self.assertIsNone(measure.blur(np.full((H, W), 100, np.float32)))


if __name__ == "__main__":
    unittest.main()
