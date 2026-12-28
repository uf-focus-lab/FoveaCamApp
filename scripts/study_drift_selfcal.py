#!/usr/bin/env python3
"""python3 scripts/study_drift_selfcal.py — the rolls' sigmas over forty rigs, about twenty seconds. For a change of drift-selfcal.py."""
import math
import unittest

import numpy as np

from test_drift_selfcal import RIG, dsc


class Sigmas(unittest.TestCase):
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

if __name__ == "__main__":
    unittest.main()
