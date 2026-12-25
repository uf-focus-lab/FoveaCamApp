#!/usr/bin/env python3
"""python3 scripts/test_target_detect.py — synthetic frames only."""
import importlib.util
import math
import pathlib
import sys
import unittest
from dataclasses import replace

import cv2
import numpy as np

spec = importlib.util.spec_from_file_location("target_detect", pathlib.Path(__file__).with_name("target-detect.py"))
td = sys.modules["target_detect"] = importlib.util.module_from_spec(spec)
spec.loader.exec_module(td)

FAST = dict(supersample=4)


class Geometry(unittest.TestCase):
    def test_the_disc_center_is_the_centroid_of_its_image(self):
        layout = td.fixture_layouts()[1500]
        view = td.look_at(layout, td.FOVEA_F, 1500, yaw=0.6, pitch=0.2)
        uv, r = np.array([[1700.0, 900.0]]), 200.0                    # a huge disc: the shift is 0.2 px at a real dot
        a = (np.arange(20000) + 0.5) / 20000 * 2 * math.pi
        e = td.apply(view.H, uv + r * np.stack([np.cos(a), np.sin(a)], 1)); o = e.mean(0); e -= o; f = np.roll(e, -1, 0)
        cross = e[:, 0] * f[:, 1] - f[:, 0] * e[:, 1]
        centroid = o + ((e + f) * cross[:, None]).sum(0) / (3 * cross.sum())
        self.assertGreater(np.linalg.norm(centroid - td.apply(view.H, uv)[0]), 5)
        np.testing.assert_allclose(td.disc_center(view.H, uv, r)[0], centroid, atol=1e-3)

    def test_the_layout_draws_the_dictionary(self):
        bits = cv2.aruco.getPredefinedDictionary(cv2.aruco.DICT_4X4_250)
        source = (pathlib.Path(__file__).parent.parent / "app/lib/target-pattern.ts").read_text().split("const BITS =")[1].split(";")[0]
        code = "".join(part for part in source.split('"')[1::2])
        for i in range(250):
            drawn = np.array(cv2.aruco.generateImageMarker(bits, i, 6))[1:5, 1:5].ravel() > 0
            self.assertEqual(int(code[4 * i:4 * i + 4], 16), int("".join("01"[int(b)] for b in drawn), 2), i)


class Frames(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.light = {d: td.panel(l) for d, l in td.fixture_layouts().items()}

    def run_case(self, camera, distance, optics, seed=1, **pose):
        found, truth, view, raw = td.trial(camera, distance, replace(optics, **FAST), seed, light=self.light[distance], **pose)
        error = found.xy - np.array([truth[i] for i in found.ids]).reshape(-1, 2)
        return found, error, view, raw

    def check(self, found, error, dots, rms):
        self.assertEqual(found.faults, [])
        self.assertGreater(len(found.ids), dots)
        self.assertLess(np.abs(error).max(), 0.3)                      # a wrong name is a whole cell off
        self.assertLess(np.sqrt(np.mean(error**2)), rms)
        self.assertLess(np.abs(error.mean(0)).max(), 0.004)

    def test_the_wide_frame(self):
        found, error, _, _ = self.run_case("wide", 3000, td.Optics())
        self.check(found, error, 1000, 0.02)
        self.assertEqual(found.revision, 2)

    def test_a_turned_panel_is_measured_as_ellipse_centers(self):
        found, error, view, _ = self.run_case("wide", 3000, td.Optics(), yaw=0.52)
        self.check(found, error, 900, 0.02)

    def test_fovea_patches_that_resolve_the_display_pixels(self):
        for distance, seed in ((3000, 1), (3000, 5), (1500, 2)):
            found, error, _, _ = self.run_case("fovea", distance, td.Optics(blur=1.0), seed)
            self.check(found, error, 40, 0.02)

    def test_a_defocused_fovea(self):
        found, error, _, _ = self.run_case("fovea", 1500, td.Optics(blur=6.0))
        self.check(found, error, 40, 0.02)

    def test_saturated_dots_are_named_and_dropped(self):
        found, _, _, _ = self.run_case("fovea", 3000, td.Optics(blur=1.0, level=1.5))
        self.assertIn("overexposed", found.faults)
        self.assertGreater(len(found.rejected["saturated"]), 40)

    def test_what_a_frame_cannot_show(self):
        layouts = td.fixture_layouts()
        found, _, view, raw = self.run_case("fovea", 3000, td.Optics(blur=1.0), 5)
        mask = td.green_mask(raw.shape)
        self.assertEqual(td.detect(raw * 0 + 0.02, layouts[3000], mask, shrink=td.SHRINK["fovea"]).faults, ["no_target"])
        aim = td.apply(np.linalg.inv(view.H), view.center[None])[0]
        look = lambda layout, expect: td.detect(raw, layout, mask, shrink=td.SHRINK["fovea"], expect=expect)
        self.assertEqual(look(layouts[3000], aim).faults, [])
        self.assertEqual(look(layouts[3000], aim + [6 * layouts[3000].cell, 0]).faults, ["identity_conflict"])

    def test_a_wide_frame_of_another_placement_is_refused(self):
        _, _, _, raw = self.run_case("wide", 3000, td.Optics())
        found = td.detect(raw, td.fixture_layouts()[1500], td.green_mask(raw.shape))
        self.assertEqual((found.faults, len(found.ids)), (["wrong_revision"], 0))

    def test_a_frame_between_two_revisions_is_refused(self):
        layout = td.fixture_layouts()[3000]
        found, _, _, _ = td.trial("wide", 3000, td.Optics(**FAST), 1, light=td.torn(layout))
        self.assertEqual((found.faults, len(found.ids)), (["revision_mixed"], 0))

    def test_a_hidden_part_loses_only_its_own_dots(self):
        _, _, view, raw = self.run_case("wide", 3000, td.Optics())
        layout, covered = td.fixture_layouts()[3000], raw.copy()
        covered[400:600, 500:800] = 0.02
        found = td.detect(covered, layout, td.green_mask(raw.shape))
        truth = dict(zip(layout.ids.tolist(), view.discs(layout)))
        e = found.xy - np.array([truth[i] for i in found.ids])
        away = np.all((found.xy < [490, 390]) | (found.xy > [810, 610]), 1)
        self.assertLess(np.abs(e[away]).max(), 0.2)
        self.assertGreater(len(found.ids), 500)

    def test_a_misread_marker_is_outvoted(self):
        layout = td.fixture_layouts()[3000]
        view = td.look_at(layout, td.WIDE_F, 3000)
        seen = {i: view.bent(td.apply(view.H, layout.corners(i))) for i in layout.markers}
        seen[3], seen[17] = seen[17], seen[3]
        self.assertEqual(sorted(td.agree(seen, layout)), sorted(set(seen) - {3, 17}))


if __name__ == "__main__":
    unittest.main()
