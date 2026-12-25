#!/usr/bin/env python3
# ------------------------------------------------------
# Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
# This source code is licensed under the MIT license.
# You may find the full license in project root directory.
# -------------------------------------------------------
"""Three-camera drift self-calibration: the offline reference solver.

Frame: the wide camera's normalized image, x right, y down. A point at depth Z
seen by the wide camera at w is seen by eye e at w + s_e (B/2) / Z along x
(s_L = +1, s_R = -1). An eye at raw own angle a sees a fovea pixel at

    n = tan(a + d) + field * J tan(a) + (1 + zoom) q + roll * J q   J(x, y) = (-y, x)

where q is the pixel's offset from the frame center after the calibrated
homography, over the fovea focal length. Drift per eye: d (pointing, 2 mirror
angles), roll (the image about its center), field (the steering axes about
rest) and zoom (relative magnification error). A rigid turn of the camera and
mirror together is field = roll: the free parameter "turn".

One feature seen by all three cameras has unknown w and Z and leaves three
equations; Z drops out of all of them:

    yR - yL = 0      (yL + yR)/2 - wy = 0      (xL + xR)/2 - wx = 0

xL - xR = B/Z is the only place Z appears, so a common vergence offset
dxL - dxR is a change of every 1/Z. Only a feature of known range pins it.

  drift-selfcal.py table                    precision against sampling
  drift-selfcal.py synth                    recovery on synthetic scenes
  drift-selfcal.py capture DIR [DIR ...]    drift from recorded captures
  drift-selfcal.py kernel DIR [DIR ...]     the app's matcher and solver against this one on captures
  drift-selfcal.py --nominal golden FILE    vectors for app/lib/drift-solve.ts
Rig geometry comes read-only from the app store (--store), else nominal values.
"""
import argparse
import base64
import json
import math
import os
from dataclasses import dataclass, field as dc_field

import numpy as np

EYES = ("L", "R")
SIGN = {"L": 1.0, "R": -1.0}
PER_EYE = ("x", "y", "field", "roll", "zoom")
STORE = "~/Library/Application Support/fovea-cam-app/store"


# --------------------------------------------------------------------- rig

def cubic_terms(p):
    x, y = np.asarray(p, float).T
    return np.stack([x**3, x * x * y, x * y * y, y**3, x * x, x * y, y * y, x, y, np.ones_like(x)], -1)


def quadratic_terms(p):
    x, y = np.asarray(p, float).T
    return np.stack([x * x, x * y, y * y, x, y, np.ones_like(x)], -1)


@dataclass
class Rig:
    baseline: float = 200.0                       # mm
    focal: tuple = (3200.0, 3165.0)               # wide, px
    center: tuple = (720.0, 540.0)
    zoom: float = 9.0
    size: tuple = (1440, 1080)
    magnification: dict = dc_field(default_factory=dict)   # measured, per eye
    v2a: dict = dc_field(default_factory=dict)
    a2h: dict = dc_field(default_factory=dict)

    @property
    def fovea_focal(self):
        return np.array(self.focal) * self.zoom

    @property
    def fovea_px(self):
        """rad per fovea pixel"""
        return 1 / float(np.mean(self.fovea_focal))

    def angle(self, eye, volts):
        return (cubic_terms([volts]) @ self.v2a[eye])[0]

    def homography(self, eye, angle):
        return (quadratic_terms([angle]) @ self.a2h[eye])[0].reshape(3, 3)


def _points(ps):
    return np.array([[p["x"], p["y"]] for p in ps], float)


def _area(q):
    n = np.roll(q, -1, 0)
    return abs(np.sum(q[:, 0] * n[:, 1] - n[:, 0] * q[:, 1])) / 2


def _facing(points, toward):
    """app/lib/projection-geom.ts transformPoints: a marker facing the camera from this angle, 1000 sides away."""
    pitch = -toward[1]
    yaw = math.atan(math.tan(toward[0]) * math.cos(pitch))
    sp, cp, sy, cy = math.sin(pitch), math.cos(pitch), math.sin(yaw), math.cos(yaw)
    turn = np.array([[cy, 0, sy], [sp * sy, cp, -sp * cy], [-cp * sy, sp, cp * cy]])
    p = np.c_[points, np.zeros(len(points))] @ turn.T + 1000 * turn[:, 2]
    return 1000 * (p[:, :2] / p[:, 2:] - turn[:2, 2] / turn[2, 2])


def _homographies(dataset):
    """app/lib/marker.ts findPinholeProjection: the fovea image to an upright marker."""
    import cv2
    angles = np.array([[d["angle"]["x"], d["angle"]["y"]] for d in dataset])
    projected = [_facing(_points(d["obj_points"]), a) for d, a in zip(dataset, angles)]
    images = [_points(d["img_points"]) for d in dataset]
    scale = np.mean([math.sqrt(_area(i[:4]) / _area(p[:4])) for i, p in zip(images, projected)])
    H = [cv2.findHomography(i, i[:4].mean(0) + p * scale)[0].ravel() for i, p in zip(images, projected)]
    return angles, np.array(H)


def load_rig(store=STORE):
    """The rig of the store's triple, from the latest records of its cameras."""
    store = os.path.expanduser(store)

    def docs(folder):
        for name in sorted(os.listdir(os.path.join(store, folder))):
            stem = name.removesuffix(".json")
            if len(stem) == 32:
                yield json.load(open(os.path.join(store, folder, name)))

    def latest(folder, serial):
        bound = [r for r in docs(folder) if any(serial in a["cameraKey"] for a in r["outer"]["associations"])]
        return max(bound, key=lambda r: r["outer"]["created"])["inner"]

    triple = next(docs("triples"))
    serial = {k: triple[k].split("(")[1].rstrip(")") for k in "LCR"}
    cal = latest("calibrate-intrinsic", serial["C"])["calibration"]
    K = np.frombuffer(base64.b64decode(cal["camera_matrix"]["buffer"])).reshape(3, 3)
    rig = Rig(baseline=triple.get("baseline_mm") or 200.0, focal=(K[0, 0], K[1, 1]), center=(K[0, 2], K[1, 2]),
              zoom=triple.get("zoom_override") or triple.get("zoom_factor") or 9.0)
    for eye in EYES:
        dataset = latest("calibrate-extrinsic", serial[eye])["dataset"]
        volts = np.array([[d["voltage"]["x"], d["voltage"]["y"]] for d in dataset])
        ratio = [math.sqrt(_area(_points(d["img_points"])[:4]) / _area(_points(d["wide_img_points"])[:4])) for d in dataset if d.get("wide_img_points")]
        rig.magnification[eye] = triple.get("zoom_override") or (float(np.mean(ratio)) if ratio else rig.zoom)
        angles, H = _homographies(dataset)
        rig.v2a[eye] = np.linalg.lstsq(cubic_terms(volts), angles, rcond=None)[0]
        rig.a2h[eye] = np.linalg.lstsq(quadratic_terms(angles), H, rcond=None)[0]
    return rig


# ------------------------------------------------------------------- solver

@dataclass
class Feature:
    """One scene point. `a` and `q` hold the raw own angle and the fovea offset
    (rad) per eye that saw it; `inv_range` is (1/Z, sigma) in 1/mm when known."""
    pose: int
    wide: np.ndarray
    a: dict
    q: dict
    inv_range: tuple | None = None


@dataclass
class Noise:
    wide: float = 0.25 / 3200      # a wide-camera match, rad
    fovea: float = 0.5 / 28800     # a fovea match, rad
    pose: float = 0.3e-3           # the mirror's own error at one pose, rad per axis


@dataclass
class Result:
    names: list
    theta: np.ndarray
    cov: np.ndarray                # from the noise, times the poses' own scatter where that is above `noise.pose`
    spread: np.ndarray             # what each parameter scatters by across subsets of the data
    verdict: dict
    inliers: np.ndarray            # per feature
    residuals: np.ndarray          # per feature, rad: (xsum, yL, yR) against the wide view
    min_vergence: float            # dxL - dxR is at least this, from 1/Z >= 0
    faults: list
    excess: float                  # what `cov` was multiplied by

    @property
    def sigmas(self):
        return np.maximum(np.sqrt(np.diag(self.cov)), self.spread)

    def sigma(self, name):
        return float(self.sigmas[self.names.index(name)])

    def value(self, name):
        return float(self.theta[self.names.index(name)])


def _ray(feature, eye, free):
    """The eye's modelled ray at zero drift and its derivative by the drift."""
    t, q = np.tan(feature.a[eye]), np.asarray(feature.q[eye])
    columns = {
        "x": (1 + t[0] ** 2, 0), "y": (0, 1 + t[1] ** 2),
        "field": (-t[1], t[0]), "roll": (-q[1], q[0]), "zoom": (q[0], q[1]),
    }
    columns["turn"] = np.add(columns["field"], columns["roll"])
    return t + q, np.array([columns[k] for k in free]).T


def _rows(feature, rig, noise, free):
    """Depth-free equations of one feature as (b, A per eye, axis, sigma):
    b + A drift = 0."""
    rays = {e: _ray(feature, e, free) for e in feature.a}
    rows = []
    if len(rays) == 2:
        (nl, Al), (nr, Ar) = rays["L"], rays["R"]
        w = feature.wide
        rows += [
            (nr[1] - nl[1], {"L": -Al[1], "R": Ar[1]}, 1, noise.fovea * math.sqrt(2)),
            ((nl[1] + nr[1]) / 2 - w[1], {"L": Al[1] / 2, "R": Ar[1] / 2}, 1, math.hypot(noise.wide, noise.fovea / math.sqrt(2))),
            ((nl[0] + nr[0]) / 2 - w[0], {"L": Al[0] / 2, "R": Ar[0] / 2}, 0, math.hypot(noise.wide, noise.fovea / math.sqrt(2))),
        ]
        if feature.inv_range:
            z, s = feature.inv_range
            rows.append((nl[0] - nr[0] - rig.baseline * z, {"L": Al[0], "R": -Ar[0]}, 0,
                         math.hypot(noise.fovea * math.sqrt(2), rig.baseline * s)))
    else:
        (eye, (n, A)), = rays.items()
        rows.append((n[1] - feature.wide[1], {eye: A[1]}, 1, math.hypot(noise.wide, noise.fovea)))
        if feature.inv_range:
            z, s = feature.inv_range
            shift = SIGN[eye] * rig.baseline / 2
            rows.append((n[0] - feature.wide[0] - shift * z, {eye: A[0]}, 0,
                         math.hypot(math.hypot(noise.wide, noise.fovea), abs(shift * s))))
    return rows


def system(features, rig, noise, free=PER_EYE):
    """Whitened A, b over the drift of both eyes, then each pose's own mirror
    error (a zero-mean nuisance, so features of one pose do not count as
    independent looks at the pointing). `owner` maps a row to its feature."""
    k, index = len(free), {}
    entries = []
    for i, f in enumerate(features):
        for b, by_eye, axis, sigma in _rows(f, rig, noise, free):
            row = np.zeros(2 * k)
            nuisance = {}
            for eye, a in by_eye.items():
                row[EYES.index(eye) * k:][:k] = a
                gain = a[free.index("xy"[axis])]
                nuisance[index.setdefault((f.pose, eye, axis), len(index))] = gain
            entries.append((i, b / sigma, row / sigma, {c: g / sigma for c, g in nuisance.items()}))
    A = np.zeros((len(entries) + len(index), 2 * k + len(index)))
    b = np.zeros(len(A))
    owner = np.full(len(A), -1)
    for r, (i, value, row, nuisance) in enumerate(entries):
        A[r, :2 * k], b[r], owner[r] = row, value, i
        for c, g in nuisance.items():
            A[r, 2 * k + c] = g
    for c in range(len(index)):
        A[len(entries) + c, 2 * k + c] = 1 / max(noise.pose, 1e-9)
    return A, b, owner


def combinations(free):
    """Reported parameters: the pointing x of the eyes as gaze (mean, tied to the
    wide view) and vergence (difference, tied to depth); the rest per eye."""
    k = len(free)
    names, rows = ["gaze", "vergence"], np.zeros((2 * k, 2 * k))
    rows[0, 0] = rows[0, k] = 0.5
    rows[1, 0], rows[1, k] = 1, -1
    for name in free[1:]:
        for e, eye in enumerate(EYES):
            rows[len(names), e * k + free.index(name)] = 1
            names.append(f"{name}_{eye}")
    return names, rows


MIN_POSES = 6


def subset_spread(features, rig, noise, free, inliers, drift_of, P, C):
    """One sigma of every parameter from subsets of the data: the jackknife over poses, and for a
    rigid turn also half the difference between the turn of the field and that of the images."""
    poses = np.array([f.pose for f in features])
    held = [p for p in np.unique(poses) if inliers[poses == p].any()]
    if len(held) < 2:
        return np.zeros(len(C))
    without = np.array([C @ drift_of((inliers & (poses != p)).astype(float)) for p in held])
    spread = np.sqrt((len(held) - 1) / len(held) * np.sum((without - without.mean(0)) ** 2, axis=0))
    if "turn" in free:
        apart = [n for f in free for n in (("field", "roll") if f == "turn" else (f,))]
        A, b, owner = system([f for f, ok in zip(features, inliers) if ok], rig, noise, apart)
        Q = np.zeros(A.shape[1])
        Q[:2 * len(apart)] = P[0]
        x = -np.linalg.solve(A.T @ A + np.diag(Q), A.T @ b)
        for e in range(2):
            field, image = (x[e * len(apart) + apart.index(n)] for n in ("field", "roll"))
            i = 2 + 2 * (free.index("turn") - 1) + e
            spread[i] = max(spread[i], abs(field - image) / 2)
    return spread


def solve(features, rig, noise=None, free=PER_EYE, prior=10e-3, bound=None):
    """Robust drift estimate. `prior` (rad) is the zero-mean weight that keeps an
    unobservable parameter at 0 with an honest sigma instead of a singular solve;
    `bound` maps a parameter's first word to the sigma it needs to be pinned."""
    noise = noise or Noise()
    bound = {"gaze": 0.2e-3, "vergence": 0.2e-3, "y": 0.2e-3, "field": 2e-3, "roll": 1e-3, "turn": 1e-3, "zoom": 2e-3, **(bound or {})}
    A, b, owner = system(features, rig, noise, free)
    n, k = A.shape[1], 2 * len(free)
    P = np.zeros(n)
    P[:k] = 1 / prior**2
    rows = owner >= 0
    weight = np.ones(len(features))

    def step(w):
        full = np.ones(len(A))
        full[rows] = w[owner[rows]]
        N = (A * full[:, None]).T @ A + np.diag(P)
        x = -np.linalg.solve(N, A.T @ (full * b))
        r = np.zeros(len(features))
        np.maximum.at(r, owner[rows], np.abs(A[rows] @ x + b[rows]))
        return x, r, N

    # Anneal the inlier scale from the wrong-match spread down to the noise.
    x, r, N = step(weight)
    for _ in range(15):
        weight = 1 / np.maximum(r, 1.0)
        x, r, N = step(weight)
    scale = max(4.0, 2 * float(np.median(r)))
    for _ in range(25):
        weight = (1 / (1 + (r / scale) ** 2)) ** 2
        x, r, N = step(weight)
        scale = max(4.0, scale * 0.8)
    inliers = r < 4.0
    x, _, N = step(inliers.astype(float))

    names, C = combinations(free)
    V = np.linalg.inv(N)
    # The poses' own errors against what `noise.pose` lets them be once the drift has absorbed its part.
    expected = np.sum(1 - np.diag(V)[k:] / max(noise.pose, 1e-9) ** 2)
    excess = max(1.0, np.sum(x[k:] ** 2) / max(noise.pose, 1e-9) ** 2 / expected) if expected >= 1 else 1.0
    cov = C @ V[:k, :k] @ C.T * excess
    theta = C @ x[:k]
    spread = subset_spread(features, rig, noise, free, inliers, lambda w: step(w)[0][:k], P, C)
    noisy = np.sqrt(np.diag(cov))
    limits = np.array([bound[m.split("_")[0]] for m in names])
    verdict = {m: "weak" if n > l else "inconsistent" if s > l else "pinned" for m, n, s, l in zip(names, noisy, spread, limits)}

    raw = [(_ray(f, "L", free)[0] - _ray(f, "R", free)[0])[0] for f, ok in zip(features, inliers) if ok and len(f.a) == 2]
    faults = []
    if inliers.mean() < 0.5:
        faults.append("matches_disagree")
    faults += ["drift_unobservable"] if len({f.pose for f in features}) < MIN_POSES or "pinned" not in verdict.values() else []
    residuals = np.full((len(features), 3), np.nan)
    for i, f in enumerate(features):
        for e, eye in enumerate(EYES):
            if eye in f.a:
                residuals[i, 1 + e] = _ray(f, eye, free)[0][1] - f.wide[1]
        if len(f.a) == 2:
            residuals[i, 0] = sum(_ray(f, e, free)[0][0] for e in EYES) / 2 - f.wide[0]
    return Result(names, theta, cov, spread, verdict, inliers, residuals,
                  -float(min(raw)) if raw else -math.inf, faults, float(excess))


# ---------------------------------------------------------------- synthetic

def scene(rng, rig, drift, poses=25, per_pose=4, depth=(500, 20000), bad=0.0, noise=None,
          extent=(0.13, 0.11), known=None, window=10e-3):
    """Features over a grid of mirror poses; at each pose both eyes fixate one
    depth and the features scatter around it. `known` gives the first feature
    of a pose a range with this sigma (mm), for the listed poses."""
    noise = noise or Noise()
    side = math.ceil(math.sqrt(poses))
    grid = [(x, y) for y in np.linspace(-1, 1, side) for x in np.linspace(-1, 1, side)]
    grid = [grid[i] for i in np.linspace(0, len(grid) - 1, poses).round().astype(int)]
    known = known or {}
    half = np.array(rig.size) / 2 / rig.fovea_focal * 0.85
    features, truth = [], []
    for k, g in enumerate(grid):
        gaze = np.array(g) * extent
        inv = rng.uniform(1 / depth[1], 1 / depth[0])
        a = {e: np.arctan(np.tan(gaze) + [SIGN[e] * rig.baseline / 2 * inv, 0]) for e in EYES}
        jitter = {e: rng.normal(0, noise.pose, 2) for e in EYES}
        for j in range(per_pose):
            w = np.tan(gaze) + rng.uniform(-1, 1, 2) * half * [0.8, 0.95]
            z = 1 / np.clip(1 / inv * rng.uniform(0.95, 1.05), depth[0], depth[1])
            q = {}
            for e in EYES:
                t = np.tan(a[e])
                x, y, turn, roll, zoom = drift[e]
                n = w + [SIGN[e] * rig.baseline / 2 * z, 0]
                axis = t + (np.array([x, y]) + jitter[e]) * (1 + t**2) + turn * np.array([-t[1], t[0]])
                o = n - axis
                q[e] = np.linalg.solve([[1 + zoom, -roll], [roll, 1 + zoom]], o) + rng.normal(0, noise.fovea, 2)
            seen = w + rng.normal(0, noise.wide, 2)
            wrong = rng.random() < bad
            if wrong:
                seen = seen + rng.uniform(-window, window, 2)
                q["R"] = q["R"] + rng.uniform(-window, window, 2)
            features.append(Feature(k, seen, a, q, (z, z * z * known[k]) if k in known and j == 0 else None))
            truth.append(not wrong)
    return features, np.array(truth)


def random_drift(rng, pointing=5e-3, roll=10e-3, zoom=10e-3):
    return {e: np.r_[rng.uniform(-pointing, pointing, 2), rng.uniform(-roll, roll, 2), rng.uniform(-zoom, zoom)]
            for e in EYES}


def truth_vector(drift, free=PER_EYE):
    names, C = combinations(free)
    return C @ np.r_[tuple(drift[e][[PER_EYE.index(f) for f in free]] for e in EYES)]


# ------------------------------------------------------------------ matching

def flat(image, sigma):
    """Log image minus its local mean: exposure and lamp falloff drop out."""
    import cv2
    image = image.astype(np.float32)
    image = np.log(image - image.min() + 0.02 * max(float(np.ptp(image)), 1e-6))
    return (image - cv2.GaussianBlur(image, (0, 0), sigma)).astype(np.float32)


def _peak(score):
    """Sub-pixel maximum, its value, and the best score outside its lobe."""
    import cv2
    _, value, _, (x, y) = cv2.minMaxLoc(score)
    if not (0 < x < score.shape[1] - 1 and 0 < y < score.shape[0] - 1):
        return None
    dx = lambda a, b, c: 0.5 * (a - c) / min(a - 2 * b + c, -1e-9)
    at = np.array([x + dx(*score[y, x - 1:x + 2]), y + dx(*score[y - 1:y + 2, x])])
    rest = score.copy()
    cv2.circle(rest, (x, y), 6, -1, -1)
    return at, float(value), float(rest.max())


def _textured(patch, ratio=0.08):
    """Enough gradient on both axes to locate the patch in x and in y."""
    import cv2
    gx, gy = cv2.Sobel(patch, cv2.CV_32F, 1, 0), cv2.Sobel(patch, cv2.CV_32F, 0, 1)
    low, high = np.linalg.eigvalsh([[np.mean(gx * gx), np.mean(gx * gy)], [np.mean(gx * gy), np.mean(gy * gy)]])
    return high > 0 and low / high > ratio


OVER = 3  # matching pixels per wide pixel


def locate(fovea, wide, rig, look, min_depth=1000.0, y_window=15e-3, eye="L"):
    """Where the center of a fovea frame (after its calibrated homography) lies
    in the wide frame, px, with the match score and the next best one; or None.
    `look` is the predicted eye direction, None to search everywhere."""
    import cv2
    h, w = fovea.shape
    size = (int(w / rig.zoom * 0.94), int(h / rig.zoom * 0.94))
    small = lambda scale, dsize: cv2.warpAffine(
        cv2.GaussianBlur(fovea, (0, 0), 0.45 / scale), np.float32(
            [[scale, 0, (dsize[0] - 1) / 2 - scale * (w - 1) / 2], [0, scale, (dsize[1] - 1) / 2 - scale * (h - 1) / 2]]), dsize)
    needle, hay = flat(small(1 / rig.zoom, size), 12), flat(wide, 12)
    score = cv2.matchTemplate(hay, needle, cv2.TM_CCOEFF_NORMED)
    half = (np.array(size) - 1) / 2
    if look is not None:
        # The eye's ray minus its parallax: from infinity to min_depth.
        t = np.tan(look)
        far, near = t[0], t[0] - SIGN[eye] * rig.baseline / 2 / min_depth
        lo = np.array([min(far, near) - 8e-3, t[1] - y_window]) * rig.focal + rig.center - half
        hi = np.array([max(far, near) + 8e-3, t[1] + y_window]) * rig.focal + rig.center - half
        yy, xx = np.indices(score.shape)
        score = np.where((xx >= lo[0]) & (xx <= hi[0]) & (yy >= lo[1]) & (yy <= hi[1]), score, -1).astype(np.float32)
    top = _peak(score)
    if not top:
        return None
    return {"px": top[0] + half, "ncc": top[1], "second": top[2]}


def tiles(shape, columns=6, rows=5, size=300):
    h, w = shape
    for y in np.linspace(size / 2 + 30, h - size / 2 - 30, rows):
        for x in np.linspace(size / 2 + 30, w - size / 2 - 30, columns):
            yield np.array([x, y]), size


def match_tiles(fovea, wide, rig, frame, search=5, min_ncc=0.8):
    """Fovea tiles found in the wide frame around the whole-frame match:
    (fovea px, wide px, ncc)."""
    import cv2
    out = []
    hay = flat(cv2.resize(wide, None, fx=OVER, fy=OVER, interpolation=cv2.INTER_CUBIC), 10 * OVER)
    scale = OVER / rig.zoom
    blurred = cv2.GaussianBlur(fovea, (0, 0), 0.45 * rig.zoom)
    middle = (np.array(fovea.shape[::-1]) - 1) / 2
    for at, size in tiles(fovea.shape):
        n = int(size * scale) // 2 * 2 + 1
        corner = at - (n - 1) / 2 / scale
        M = np.float32([[1 / scale, 0, corner[0]], [0, 1 / scale, corner[1]]])   # match px -> fovea px
        needle = flat(cv2.warpAffine(blurred, M, (n, n), flags=cv2.INTER_LINEAR | cv2.WARP_INVERSE_MAP), 10 * OVER)
        predicted = (frame["px"] + (at - middle) / rig.zoom + 0.5) * OVER - 0.5
        lo = np.round(predicted).astype(int) - n // 2 - search * OVER
        crop = hay[max(lo[1], 0):lo[1] + n + 2 * search * OVER, max(lo[0], 0):lo[0] + n + 2 * search * OVER]
        if min(lo) < 0 or crop.shape != (n + 2 * search * OVER,) * 2 or not _textured(needle):
            continue
        top = _peak(cv2.matchTemplate(crop, needle, cv2.TM_CCOEFF_NORMED))
        if top and top[1] > min_ncc:
            out.append((at, (top[0] + lo + n // 2 + 0.5) / OVER - 0.5, top[1]))
    return out


def match_eyes(left, right, guess, size=300, search=40, min_ncc=0.8):
    """A left tile found in the right fovea: guess = (left px, right px)."""
    import cv2
    a, b = np.round(guess[0]).astype(int), np.round(guess[1]).astype(int)
    half = size // 2
    needle = left[max(a[1] - half, 0):a[1] + half, max(a[0] - half, 0):a[0] + half]
    lo = b - half - search
    crop = right[max(lo[1], 0):lo[1] + size + 2 * search, max(lo[0], 0):lo[0] + size + 2 * search]
    if min(lo) < 0 or needle.shape != (size, size) or crop.shape != (size + 2 * search,) * 2 or not _textured(needle):
        return None
    top = _peak(cv2.matchTemplate(crop, needle, cv2.TM_CCOEFF_NORMED))
    return top[0] + lo + half + (guess[0] - a) if top and top[1] > min_ncc else None


# ------------------------------------------------------------------- captures

def read_capture(path):
    """One three-camera capture: gray images, and each eye's raw own angle when
    recorded. manual-control stores the fovea already warped by its homography."""
    import cv2
    gray = lambda name: cv2.imread(os.path.join(path, name + ".png"), cv2.IMREAD_UNCHANGED).astype(np.float32).mean(2)
    meta = {e: json.load(open(os.path.join(path, n + ".json"))) for e, n in (("L", "left"), ("R", "right"))}
    warped = "intrinsics" in meta["L"]
    angle = {}
    for e in EYES:
        a = meta[e].get("angle") or meta[e].get("mirror_link", {}).get("center_pose", {}).get("angle", {}).get(e)
        angle[e] = np.array([a["x"], a["y"]]) if a else None
    return {"L": gray("left"), "R": gray("right"), "wide": gray("wide"), "angle": angle, "warped": warped}


def measure(capture, rig, pose=0):
    """Both eyes' frames found in the wide view and their features. `posed` is
    false when the capture holds no mirror pose: the pose is then taken from the
    wide view, so only roll and zoom mean anything."""
    import cv2
    out = {"frame": {}, "tiles": {}, "features": [], "posed": all(capture["angle"][e] is not None for e in EYES)}
    images, looks = {}, {}
    for e in EYES:
        a = capture["angle"][e]
        guess = a
        if a is None:   # no pose on record: the wide view gives it, up to parallax
            found = locate(capture[e], capture["wide"], rig, None)
            if found is None:
                continue
            guess = np.arctan((found["px"] - rig.center) / rig.focal)
        H = np.eye(3) if capture["warped"] else rig.homography(e, guess)
        images[e] = cv2.warpPerspective(capture[e], H, capture[e].shape[::-1], borderMode=cv2.BORDER_REPLICATE)
        looks[e] = guess
        frame = locate(images[e], capture["wide"], rig, a, eye=e)
        if frame is None:
            continue
        out["frame"][e] = frame
        out["tiles"][e] = match_tiles(images[e], capture["wide"], rig, frame)
    if len(out["frame"]) < 2:
        return out
    middle = (np.array(images["L"].shape[::-1]) - 1) / 2
    to_right = lambda w: middle + rig.zoom * (w - out["frame"]["R"]["px"])
    L, R = (cv2.GaussianBlur(images[e], (0, 0), 1.5) for e in EYES)
    q = lambda p: (p - middle) / rig.fovea_focal
    direction = lambda w: (w - rig.center) / rig.focal
    for at, w, _ in out["tiles"]["L"]:
        r = match_eyes(L, R, (at, to_right(w)))
        seen = {"L": q(at)} if r is None else {"L": q(at), "R": q(r)}
        out["features"].append(Feature(pose, direction(w), {e: looks[e] for e in seen}, seen))
    for at, w, _ in out["tiles"]["R"]:
        out["features"].append(Feature(pose, direction(w), {"R": looks["R"]}, {"R": q(at)}))
    return out


# ------------------------------------------------------------------------ CLI

def mrad(v):
    return f"{v * 1e3:7.3f}"


def bundle_sigma(features, rig, noise, height=0.0, forward=0.0, pupil=0.0, prior=1.0, free=PER_EYE):
    """Drift sigma from the full problem (every feature's direction and depth
    unknown) for eyes `height` above and `forward` of the wide camera whose
    center of projection travels `pupil` mm per unit of tan(angle). Checks the
    depth-free equations and answers what an off-line camera adds."""
    k = len(free)
    index = {key: 2 * k + i for i, key in enumerate(sorted({(f.pose, e, c) for f in features for e in f.a for c in (0, 1)}))}
    N = np.zeros((2 * k + len(index),) * 2)
    N[range(2 * k), range(2 * k)] = 1 / prior**2
    N[range(2 * k, len(N)), range(2 * k, len(N))] = 1 / noise.pose**2
    for f in features:
        t = {e: np.tan(f.a[e]) for e in f.a}
        z = np.mean([SIGN[e] * (_ray(f, e, free)[0][0] - f.wide[0]) for e in f.a]) * 2 / rig.baseline
        A, X = [np.zeros(len(N))] * 2, [[1 / noise.wide, 0, 0], [0, 1 / noise.wide, 0]]
        for e in f.a:
            b = np.array([-SIGN[e] * rig.baseline / 2, -height]) + pupil * t[e]
            depth = 1 - forward * z
            n = (f.wide - b * z) / depth
            slope = (-b + forward * n) / depth
            _, J = _ray(f, e, free)
            for c in (0, 1):
                row = np.zeros(len(N))
                row[EYES.index(e) * k:][:k] = J[c] / noise.fovea
                row[index[f.pose, e, c]] = J[c][c] / noise.fovea
                A.append(row)
                X.append([-(c == 0) / depth / noise.fovea, -(c == 1) / depth / noise.fovea, -slope[c] / noise.fovea])
        if f.inv_range:
            A.append(np.zeros(len(N)))
            X.append([0, 0, 1 / f.inv_range[1]])
        A, X = np.array(A), np.array(X)
        U, S, _ = np.linalg.svd(X, full_matrices=False)
        A = A - U[:, S > 1e-9 * S[0]] @ (U[:, S > 1e-9 * S[0]].T @ A)
        N += A.T @ A
    names, C = combinations(free)
    return dict(zip(names, np.sqrt(np.diag(C @ np.linalg.inv(N)[:2 * k, :2 * k] @ C.T))))


def cmd_table(rig, _):
    zero = {e: np.zeros(len(PER_EYE)) for e in EYES}
    edge = {"roll": 720 * rig.fovea_px, "zoom": 720 * rig.fovea_px, "field": 0.13}
    show = lambda s: "  ".join(f"{m[:-2] if m.endswith('_L') else m} {v * 1e3:.3f} ({v * edge.get(m.split('_')[0], 1) / rig.fovea_px:.1f})"
                               for m, v in s.items() if not m.endswith("_R"))
    print(f"baseline {rig.baseline} mm, wide focal {np.round(rig.focal, 1)} px, zoom {rig.zoom}, 1 fovea px = {rig.fovea_px * 1e3:.4f} mrad")
    print("sigma, mrad (fovea px; roll and zoom at the frame edge, field at 0.13 rad). No drift prior.")
    for repeat in (0.3e-3, 0.05e-3):
        noise = Noise(pose=repeat)
        print(f"\nmirror repeatability {repeat * 1e3:.2f} mrad")
        for n, poses in ((20, 5), (100, 25), (500, 49)):
            features, _ = scene(np.random.default_rng(1), rig, zero, poses, max(1, round(n / poses)), noise=noise)
            r = solve(features, rig, noise, prior=1.0)
            print(f"  N={n:3d} poses={poses:2d}  {show(dict(zip(r.names, np.sqrt(np.diag(r.cov)))))}")
    noise = Noise()
    print("\nwhat pins vergence, 25 poses x 4 features: sigma, mrad (fovea px)")
    any_depth = {"depth": (500, 20000)}
    five = {k: 10.0 for k in (6, 8, 12, 16, 18)}
    for title, geometry, options in (
            ("collinear cameras, no known depth", {}, any_depth),
            ("wide camera 20 mm off the line", {"height": 20}, any_depth),
            ("wide camera 20 mm behind the line", {"forward": 20}, any_depth),
            ("pupil travels 40 mm / rad", {"pupil": 40}, any_depth),
            ("one feature near 5 m, taped +-10 mm", {}, {"depth": (4900, 5100), "known": {12: 10.0}}),
            ("the same at 5 poses", {}, {"depth": (4900, 5100), "known": five})):
        features, _ = scene(np.random.default_rng(1), rig, zero, 25, 4, noise=noise, **options)
        s = bundle_sigma(features, rig, noise, **geometry)["vergence"]
        print(f"  {title:38s} {s * 1e3:7.3f} ({s / rig.fovea_px:.1f})")
    for far in (1e5, 1e6):   # all ranges share one unknown: 1/Z anywhere in [0, 1/far]
        s = math.hypot(rig.baseline / far / math.sqrt(12), noise.pose * math.sqrt(2 / 25))
        print(f"  {f'every feature beyond {far / 1e3:.0f} m':38s} {s * 1e3:7.3f} ({s / rig.fovea_px:.1f})")


def cmd_synth(rig, args):
    print("RMS error, mrad, over random drifts (pointing +-5, roll and field +-10)")
    for title, options in (("0.5-20 m", {}), ("2-4 m", {"depth": (2000, 4000)}), ("5-200 m", {"depth": (5000, 200000)}),
                           ("30 % bad matches", {"bad": 0.3}), ("one range known to 10 mm", {"known": {12: 10.0}, "depth": (2000, 10000)}),
                           ("N = 20", {"poses": 5})):
        errors, sigmas, inl = [], [], []
        for seed in range(args.trials):
            rng = np.random.default_rng(seed)
            drift = random_drift(rng)
            features, _ = scene(rng, rig, drift, **options)
            r = solve(features, rig)
            errors.append(r.theta - truth_vector(drift))
            sigmas.append(np.sqrt(np.diag(r.cov)))
            inl.append(r.inliers.mean())
        rms, s = np.sqrt(np.mean(np.square(errors), 0)), np.mean(sigmas, 0)
        print(f"\n{title}: inliers {np.mean(inl):.2f}; verdict {[m for m, v in r.verdict.items() if v == 'weak'] or 'all pinned'} weak")
        print("   " + "  ".join(f"{m}{mrad(e)} (sigma{mrad(x)})" for m, e, x in zip(r.names, rms, s)))


def cmd_capture(rig, args):
    free, posed = ("x", "y", "roll", "zoom"), []

    def show(features, only=None):
        r = solve(features, rig, free=free)
        print(f"  {len(features)} features ({sum(len(f.a) == 2 for f in features)} in all three cameras), "
              f"{r.inliers.mean():.0%} inliers" + ("" if only else f", vergence >= {r.min_vergence * 1e3:.2f} mrad"))
        for name in r.names:
            if name != "vergence" and (not only or name.split("_")[0] in only):
                print(f"    {name:7s}{mrad(r.value(name))} +- {r.sigma(name) * 1e3:.3f} mrad  {r.verdict[name]}")

    for pose, path in enumerate(args.dirs):
        m = measure(read_capture(path), rig, pose)
        print(f"\n{path}")
        for e, f in m["frame"].items():
            print(f"  {e}: at wide {np.round(f['px'], 1)} px, ncc {f['ncc']:.3f} (next {f['second']:.3f}), {len(m['tiles'][e])}/30 tiles")
        if not m["features"]:
            print("  no match")
            continue
        if m["posed"]:
            posed.append(m["features"])
        show(m["features"], None if m["posed"] else ("roll", "zoom"))
    if len(posed) > 1:
        print(f"\nall {len(posed)} poses together")
        show(sum(posed, []))


def spread(points, rig):
    """How far wide positions scatter about an affine map of the fovea ones, y alone since depth
    moves a feature along x: RMS and worst, mrad, the magnification and the roll, mrad. (fovea px, wide px) rows."""
    f, w = (np.array([p[i] for p in points], float) for i in (0, 1))
    A = np.c_[f - f.mean(0), np.ones(len(f))]
    x = np.linalg.lstsq(A, w[:, 1], rcond=None)[0]
    left = (w[:, 1] - A @ x) / rig.focal[1] * 1e3
    return math.sqrt(np.mean(left**2)), float(np.abs(left).max()), 1 / x[1], x[0] / x[1] * 1e3


def cmd_kernel(rig, args):
    """The app's kernel, sample builder and solver, run by node on the frames `measure` reads."""
    import cv2
    import subprocess
    import tempfile
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    point = lambda v: {"x": float(v[0]), "y": float(v[1])}
    zoom = {e: args.zoom or rig.magnification.get(e, rig.zoom) for e in EYES}
    with tempfile.TemporaryDirectory() as scratch:
        jobs, ours = [], []
        for i, path in enumerate(args.dirs):
            capture = read_capture(path)
            m = measure(capture, rig, i)
            ours.append(m)
            if len(m["frame"]) < 2:
                raise SystemExit(f"{path}: the reference does not find both eyes")
            look = {e: capture["angle"][e] if m["posed"] else np.arctan((m["frame"][e]["px"] - rig.center) / rig.focal) for e in EYES}
            files = {}
            for key, name in (("L", "left"), ("R", "right"), ("wide", "wide")):
                image = cv2.imread(os.path.join(path, name + ".png"), cv2.IMREAD_UNCHANGED)
                image = (image >> 8).astype(np.uint8) if image.dtype == np.uint16 else image
                files[key] = os.path.join(scratch, f"{i}-{key}")
                cv2.cvtColor(image, cv2.COLOR_BGR2RGBA).tofile(files[key])
            jobs.append({"files": files, "angle": {e: point(look[e]) for e in EYES},
                         "homography": {e: (np.eye(3) if capture["warped"] else rig.homography(e, look[e])).ravel().tolist() for e in EYES}})
        size = {"width": rig.size[0], "height": rig.size[1]}
        job = {"captures": jobs, "rig": {"size": size, "focal": point(rig.focal), "center": point(rig.center), "zoom": zoom, "baseline": rig.baseline}}
        done = subprocess.run([os.environ.get("NODE", "/opt/homebrew/bin/node"), os.path.join(root, "scripts", "drift-kernel.mjs")],
                              input=json.dumps(job), capture_output=True, text=True, cwd=os.path.join(root, "app"))
        if done.returncode:
            raise SystemExit(done.stderr)
    print("magnification " + ", ".join(f"{e} {z:.3f}" for e, z in zoom.items()) + f"; the reference uses {rig.zoom}")
    for path, m, app in zip(args.dirs, ours, json.loads(done.stdout)):
        print(f"\n{path}" + ("" if m["posed"] else "  (no pose on record: only roll means anything)"))
        for e in EYES:
            f, t = app["frame"][e], app["tiles"][e]
            print(f"  {e} reference: wide {np.round(m['frame'][e]['px'], 2)}, ncc {m['frame'][e]['ncc']:.3f} (next {m['frame'][e]['second']:.3f})")
            print(f"  {e} app      : wide [{f['at']['x']:.2f} {f['at']['y']:.2f}], ncc {f['score']:.3f} (next {f['second']:.3f}), located {app['located'][e]}, "
                  f"ms {', '.join(f'{x:.0f}' for x in app['ms'][e])}" if f else f"  {e} app      : not found")
            pairs = {"reference": [(a, w) for a, w, _ in m["tiles"][e]],
                     "app": [((x["fovea"]["x"], x["fovea"]["y"]), (x["wide"]["x"], x["wide"]["y"])) for x in t]}
            for name, points in pairs.items():
                s = spread(points, rig) if len(points) > 4 else None
                print(f"    {name:9s} {len(points):2d} tiles" + (f", y scatter {s[0]:.3f} worst {s[1]:.3f} mrad, magnification {s[2]:.3f}, roll {s[3]:.2f}" if s else ""))
        if not app["samples"]:
            continue
        ts = features_of(app["samples"])
        free = ("x", "y", "roll", "zoom")
        solved = {"reference": solve(m["features"], rig, free=free), "app matches, reference solver": solve(ts, rig, free=free)}
        for name, r in solved.items():
            print(f"  {name}: " + "  ".join(f"{n}{mrad(r.value(n))}+-{r.sigma(n) * 1e3:.2f}" for n in r.names if n != "vergence") + f"  inliers {r.inliers.mean():.0%}")
        s = app["solution"]
        print("  app matches, app solver: " + "  ".join(f"{n}{mrad(p['value'])}+-{p['sigma'] * 1e3:.2f}" for n, p in s["parameters"].items() if n != "vergence")
              + f"  inliers {s['inlierRatio']:.0%} of {s['features']}, {sum(len(f.a) == 2 for f in ts)} in all three cameras")


RIGID = ("x", "y", "turn", "zoom")   # zoom is the error of the assumed magnification
RIGID_NAMES = {"gaze": "gaze", "vergence": "vergence", "y_L": "tiltL", "y_R": "tiltR", "turn_L": "rollL", "turn_R": "rollR"}


def samples_of(features):
    """Features as the MatchSample list of app/lib/drift-solve.ts."""
    point = lambda v: {"x": float(v[0]), "y": float(v[1])}
    return [{"pose": f.pose, "feature": i, "eye": e, "angle": point(f.a[e]), "offset": point(f.q[e]), "wide": point(f.wide),
             **({"inverseRange": {"value": float(f.inv_range[0]), "sigma": float(f.inv_range[1])}} if f.inv_range else {})}
            for i, f in enumerate(features) for e in f.a]


def features_of(samples):
    """The reverse of samples_of."""
    out, vec = {}, lambda p: np.array([p["x"], p["y"]])
    for s in samples:
        f = out.setdefault((s["pose"], s["feature"]), Feature(s["pose"], vec(s["wide"]), {}, {}))
        f.a[s["eye"]], f.q[s["eye"]] = vec(s["angle"]), vec(s["offset"])
        if s.get("inverseRange"):
            f.inv_range = (s["inverseRange"]["value"], s["inverseRange"]["sigma"])
    return list(out.values())


def rigid_solution(features, rig):
    """The oracle's answer for one rigid turn per eye, named as in drift-solve.ts."""
    r = solve(features, rig, free=RIGID, bound={"zoom": math.inf})
    order = [r.names.index(n) for n in RIGID_NAMES]
    scale = {e: 1 / (1 + r.value(f"zoom_{e}")) for e in EYES}
    return {"names": list(RIGID_NAMES.values()), "theta": r.theta[order].tolist(), "cov": r.cov[np.ix_(order, order)].tolist(), "sigma": r.sigmas[order].tolist(),
            "verdict": {name: r.verdict[n] for n, name in RIGID_NAMES.items()}, "inliers": [bool(i) for i in r.inliers], "faults": r.faults,
            "magnification": {e: {"value": scale[e], "sigma": r.sigma(f"zoom_{e}") * scale[e] ** 2} for e in EYES}}


def cmd_golden(rig, args):
    nine = {k: 10.0 for k in (6, 7, 8, 11, 12, 13, 16, 17, 18)}   # as many looks as the app takes at a known range
    cases = []
    for name, seed, options in (
            ("0.5 to 20 m", 0, {}),
            ("30 % wrong matches", 1, {"bad": 0.3}),
            ("range known at nine poses", 2, {"depth": (4900, 5100), "known": nine}),
            ("one pose", 3, {"poses": 1, "per_pose": 24}),
            ("unrelated matches", 4, {"bad": 1.0})):
        rng = np.random.default_rng(seed)
        drift = {}
        for e in EYES:
            x, y, turn = rng.uniform(-5e-3, 5e-3), rng.uniform(-5e-3, 5e-3), rng.uniform(-10e-3, 10e-3)
            drift[e] = np.array([x, y, turn, turn, rng.uniform(-20e-3, 20e-3)])
        features, good = scene(rng, rig, drift, **options)
        for i, f in enumerate(features):     # a feature seen by one eye only
            if i % 11 == 3:
                f.a, f.q = {"R": f.a["R"]}, {"R": f.q["R"]}
        cases.append({"name": name, "baselineMm": rig.baseline, "samples": samples_of(features),
                      "truth": {e: {"x": drift[e][0], "y": drift[e][1], "roll": drift[e][2], "magnification": 1 / (1 + drift[e][4])} for e in EYES},
                      "good": [bool(g) for g in good], "oracle": rigid_solution(features, rig)})
    with open(args.file, "w") as out:
        out.write(json.dumps({"generator": "python3 scripts/drift-selfcal.py --nominal golden app/test/fixtures/drift-solve.json",
                              "cases": cases}, separators=(",", ":")) + "\n")
    print(f"{args.file}: {len(cases)} cases, {sum(len(c['samples']) for c in cases)} samples")


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--store", default=STORE)
    p.add_argument("--nominal", action="store_true", help="nominal geometry, no store")
    sub = p.add_subparsers(dest="command", required=True)
    sub.add_parser("table")
    sub.add_parser("synth").add_argument("--trials", type=int, default=40)
    sub.add_parser("capture").add_argument("dirs", nargs="+")
    kernel = sub.add_parser("kernel")
    kernel.add_argument("dirs", nargs="+")
    kernel.add_argument("--zoom", type=float, help="magnification the app assumes, instead of the measured one")
    sub.add_parser("golden").add_argument("file")
    args = p.parse_args()
    rig = Rig() if args.nominal else load_rig(args.store)
    {"table": cmd_table, "synth": cmd_synth, "capture": cmd_capture, "kernel": cmd_kernel, "golden": cmd_golden}[args.command](rig, args)


if __name__ == "__main__":
    main()
