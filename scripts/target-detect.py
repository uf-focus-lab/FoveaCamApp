#!/usr/bin/env python3
# ------------------------------------------------------
# Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
# This source code is licensed under the MIT license.
# You may find the full license in project root directory.
# -------------------------------------------------------
"""Dots of the calibration target in one raw camera frame: the reference detector.

Input: the green pixels of a Bayer frame, before demosaicing and undistortion.
1. ArUco markers name the place. The largest set of markers that agree on one
   homography is believed; the others are listed as `misread`.
2. The homography predicts every dot. Dots near the markers refine it, then a
   homography with a cubic residual (the lens) predicts the whole frame.
   Placements share codes and look alike, so a frame without a corner marker
   cannot tell the revision: the wide frame of the same pose vouches for it.
3. A dot's center is the centroid of value minus background, both inside the
   dot's own lattice cell seen by the camera. Nothing is thresholded, so the
   background's noise cannot bias it.

The centroid of a uniform disc is the center of its image ellipse, not the image
of its center. The detector returns plain centroids, which scripts/rig-solve.py
expects, and beside each its `shift` from the image of the dot's own center.

core/src/TargetDetector.cpp is the native port. test/target-detector.cpp holds it
to this file on the frames `cases` writes.

Pixel coordinates are OpenCV's: the center of the first pixel is (0, 0).
Display coordinates (u, v) count device pixels from the panel's top left edge.

  target-detect.py report           errors on synthetic frames of both cameras
  target-detect.py figures DIR      the same as histograms, and the rendered frames
  target-detect.py cases DIR        frames with what this detector finds in them
  target-detect.py screen DIR       the same frames of a browser's screenshots, DIR/*.png beside their
                                    layouts, against the exact raster (`target-pattern.mjs viewer`)
"""
import argparse
import json
import math
import pathlib
from dataclasses import dataclass, field

import cv2
import numpy as np

LAYOUTS = pathlib.Path(__file__).parent.parent / "app/test/fixtures/target-pattern.json"
SIZE = (1440, 1080)
WIDE_F, FOVEA_F = 3200.0, 28800.0

# Radii around a dot, in lattice cells (a dot's own radius is 0.2, the nearest
# neighbour begins at 0.8, a marker's frame at 0.6).
FLAT, EDGE, FAR = 0.38, 0.46, 0.58
SEED = 0.3                 # a centroid further than this from its prediction is another dot
SHAPE = 0.2                # allowed relative difference of a dot's second moment
FOUND = 0.7                # share of the predicted dots a believed identity must find
MIN_DOTS = 12
FIRST_CORNER = 186         # markers from here name a corner and the revision


@dataclass
class Layout:
    spec: dict
    ids: np.ndarray        # dots
    uv: np.ndarray
    markers: dict          # id -> center

    @classmethod
    def of(cls, doc):
        dots = np.array(doc["dots"], float)
        return cls({k: v for k, v in doc.items() if k not in ("dots", "markers")}, dots[:, 0].astype(int), dots[:, 1:], {int(m[0]): np.array(m[1:], float) for m in doc["markers"]})

    def __getattr__(self, name):
        try:
            return self.__dict__["spec"][name]
        except KeyError:
            raise AttributeError(name)

    def mm(self, uv):
        return (np.asarray(uv, float) - [self.width / 2, self.height / 2]) * self.pitchMm

    def corners(self, marker):
        return self.corners_at(self.markers[marker])

    def corners_at(self, place):
        h = 3 * self.module
        return place + np.array([[-h, -h], [h, -h], [h, h], [-h, h]], float)


def fixture_layouts():
    return {l["distanceMm"]: Layout.of(l) for l in json.loads(LAYOUTS.read_text())["layouts"]}


# ------------------------------------------------------------- geometry

def homography(src, dst, weight=None):
    """Least squares, normalized; at least four points."""
    def normal(p):
        c = p.mean(0); s = math.sqrt(2) / max(np.mean(np.linalg.norm(p - c, axis=1)), 1e-12)
        return np.array([[s, 0, -s * c[0]], [0, s, -s * c[1]], [0, 0, 1]])
    A, B = normal(src), normal(dst)
    s, d = src * A[0, 0] + A[:2, 2], dst * B[0, 0] + B[:2, 2]
    o, z = np.ones(len(s)), np.zeros(len(s))
    M = np.concatenate([np.stack([s[:, 0], s[:, 1], o, z, z, z, -d[:, 0] * s[:, 0], -d[:, 0] * s[:, 1], -d[:, 0]], 1),
                        np.stack([z, z, z, s[:, 0], s[:, 1], o, -d[:, 1] * s[:, 0], -d[:, 1] * s[:, 1], -d[:, 1]], 1)])
    if weight is not None:
        M *= np.concatenate([weight, weight])[:, None]
    H = np.linalg.inv(B) @ np.linalg.eigh(M.T @ M)[1][:, 0].reshape(3, 3) @ A
    return H / H[2, 2]


def apply(H, p):
    q = np.asarray(p, float) @ H[:, :2].T + H[:, 2]
    return q[:, :2] / q[:, 2:]


def disc_center(H, uv, radius):
    """Center of the image ellipse of a disc at uv on the plane H maps to the image."""
    X = np.asarray(uv, float) @ H[:, :2].T + H[:, 2]
    q = X * X[:, 2:] - radius**2 * (H[:, :2] @ H[2, :2])
    return q[:, :2] / q[:, 2:]


class PlaneMap:
    """Display to image: a homography, and a cubic of what it leaves."""

    def __init__(self, uv, xy, cubic):
        self.H = homography(uv, xy)
        self.center, self.scale = uv.mean(0), max(np.ptp(uv, 0).max() / 2, 1)
        self.c = np.linalg.lstsq(self.terms(uv), xy - apply(self.H, uv), rcond=None)[0] if cubic else np.zeros((10, 2))

    def terms(self, uv):
        x, y = ((uv - self.center) / self.scale).T
        return np.stack([np.ones_like(x), x, y, x * x, x * y, y * y, x**3, x * x * y, x * y * y, y**3], 1)

    def __call__(self, uv):
        return apply(self.H, uv) + self.terms(uv) @ self.c

    def jacobian(self, uv):
        """(n, 2, 2) d image / d display."""
        h = 0.5
        return np.stack([(self(uv + d) - self(uv - d)) / (2 * h) for d in (np.array([h, 0]), np.array([0, h]))], -1)


# ------------------------------------------------------------- detection

def green_mask(shape):
    """Where a BayerRG (or BayerBG) frame has its green pixels."""
    y, x = np.indices(shape)
    return (x + y) % 2 == 1


def filled(raw, mask):
    """A frame with a value at every pixel: the mean of the green neighbours."""
    if mask.all():
        return raw
    k = np.array([[0, 1, 0], [1, 0, 1], [0, 1, 0]], np.float32)
    v, n = cv2.filter2D(np.where(mask, raw, 0).astype(np.float32), -1, k), cv2.filter2D(mask.astype(np.float32), -1, k)
    return np.where(mask, raw, v / np.maximum(n, 1))


def find_markers(image, layout, scale):
    """{id: corners} of the markers the layout has, and of the others. `scale` shrinks a fovea frame."""
    small = cv2.resize(image.astype(np.float32), None, fx=scale, fy=scale, interpolation=cv2.INTER_AREA) if scale != 1 else image
    lo, hi = np.min(small), np.max(small)
    small = np.clip((small - lo) * 255 / max(hi - lo, 1e-9), 0, 255).astype(np.uint8)
    corners, ids, _ = cv2.aruco.ArucoDetector(cv2.aruco.getPredefinedDictionary(cv2.aruco.DICT_4X4_250)).detectMarkers(small)
    out = {} if ids is None else {int(i): (c[0].astype(float) + 0.5) / scale - 0.5 for i, c in zip(ids.ravel(), corners)}
    return {i: c for i, c in out.items() if i in layout.markers}, {i: c for i, c in out.items() if i not in layout.markers}


def agree(markers, layout):
    """The largest set of markers one marker's homography explains."""
    best = []
    for i, c in markers.items():
        H = homography(layout.corners(i), c)
        near = []
        for j, d in markers.items():
            reach = np.linalg.norm(layout.markers[j] - layout.markers[i]) / layout.cell
            if off_place(H, layout.markers[j], d, layout) < 0.4 + 0.1 * reach:
                near.append(j)
        if len(near) > len(best):
            best = near
    return best


def off_place(H, place, corners, layout):
    """Distance of a marker from where H puts `place`, in lattice cells of its own size."""
    side = np.linalg.norm(corners[1] - corners[0]) / (6 * layout.module)
    return np.linalg.norm(apply(H, layout.corners_at(place)).mean(0) - corners.mean(0)) / (layout.cell * side)


def mixed(H, foreign, named, layout):
    """Whether a corner of this layout shows another revision's marker."""
    own = [i for i in named if i >= FIRST_CORNER]
    corner = lambda i: layout.markers.get(own[0] - (own[0] - FIRST_CORNER) % 4 + (i - FIRST_CORNER) % 4)
    return bool(own) and any(i >= FIRST_CORNER and corner(i) is not None and off_place(H, corner(i), c, layout) < 2 for i, c in foreign.items())


@dataclass
class Centroid:
    xy: np.ndarray
    peak: float            # above the background
    moment: float          # mean second moment in the lattice, cells squared
    sigma: float           # px per axis, from the background's noise
    saturated: int


def centroid(image, mask, seed, J, cell, full):
    """One dot. J maps display pixels to image pixels at the dot. None when its
    cell leaves the frame."""
    K = J * cell                               # lattice cells to image pixels
    reach = FAR * np.sqrt(np.sum(K**2, 1))     # half extent of the ellipse |cells| = FAR
    inverse, h, w = np.linalg.inv(K), *image.shape
    c = np.array(seed, float)
    for _ in range(4):
        x0, y0 = np.ceil(c - reach - 1).astype(int); x1, y1 = np.floor(c + reach + 1).astype(int)
        if x0 < 0 or y0 < 0 or x1 >= w or y1 >= h:
            return None
        y, x = np.mgrid[y0:y1 + 1, x0:x1 + 1]
        value, valid = image[y0:y1 + 1, x0:x1 + 1], mask[y0:y1 + 1, x0:x1 + 1]
        dx, dy = x - c[0], y - c[1]
        q = np.hypot(inverse[0, 0] * dx + inverse[0, 1] * dy, inverse[1, 0] * dx + inverse[1, 1] * dy)
        ring = valid & (q > EDGE) & (q < FAR)
        if ring.sum() < 8:
            return None
        level = np.mean(value[ring])
        weight = np.where(valid, np.clip((EDGE - q) / (EDGE - FLAT), 0, 1), 0)
        mass = weight * (value - level); total = mass.sum()
        if total <= 0:
            return None
        step = np.array([np.sum(mass * dx), np.sum(mass * dy)]) / total
        c = c + step
        if np.linalg.norm(c - seed) > SEED * np.min(np.linalg.norm(K, axis=0)):
            return None
        if np.linalg.norm(step) < 1e-4:
            break
    noise = np.std(value[ring])
    spread = math.sqrt(np.sum(weight**2 * (dx**2 + dy**2)) / 2)
    return Centroid(c, float(np.max(value[valid & (q < FLAT)]) - level), float(np.sum(mass * q**2) / total / 2), float(noise * spread / total),
                    int(np.sum(value[valid & (q < FLAT)] >= full)))


@dataclass
class Detection:
    ids: np.ndarray
    xy: np.ndarray
    sigma: np.ndarray
    peak: np.ndarray
    shift: np.ndarray = field(default_factory=lambda: np.zeros((0, 2)))   # xy minus the image of the dot's center
    revision: int | None = None
    markers: dict = field(default_factory=dict)
    rejected: dict = field(default_factory=dict)       # reason -> dot ids
    misread: list = field(default_factory=list)
    faults: list = field(default_factory=list)


def nothing(fault, **more):
    return Detection(np.zeros(0, int), np.zeros((0, 2)), np.zeros(0), np.zeros(0), faults=[fault], **more)


def detect(raw, layout, mask=None, full=1.0, shrink=1.0, expect=None):
    """Every dot of `layout` in a frame. `full`: the saturated value. `shrink`: the
    marker search's image scale. `expect`: a display point the frame should show at
    its center, from the current calibration; it settles a single misread marker.

    Faults: `no_target`, `wrong_revision`, `revision_mixed`, `identity_conflict`,
    `too_few_dots`, `overexposed`."""
    raw = np.asarray(raw, float); mask = np.ones(raw.shape, bool) if mask is None else mask
    h, w = raw.shape
    seen, foreign = find_markers(filled(raw, mask), layout, shrink)
    misread = sorted(foreign)
    named = agree(seen, layout) if seen else []
    if any(i >= FIRST_CORNER for i in misread) and not any(i >= FIRST_CORNER for i in named):
        return nothing("wrong_revision", misread=sorted(misread + list(seen)))
    if not named:
        return nothing("no_target", misread=misread)
    misread = sorted(misread + [i for i in seen if i not in named])
    uv, xy = np.concatenate([layout.corners(i) for i in named]), np.concatenate([seen[i] for i in named])
    middle = np.array([[(w - 1) / 2, (h - 1) / 2]])
    if expect is not None and np.linalg.norm(apply(np.linalg.inv(homography(uv, xy)), middle)[0] - expect) > 3 * layout.cell:
        return nothing("identity_conflict", misread=sorted(misread + named))
    if mixed(homography(uv, xy), foreign, named, layout):
        return nothing("revision_mixed", misread=misread, markers={i: seen[i] for i in named})
    places = np.array([layout.markers[i] for i in named])
    beside = np.min(np.max(np.abs(layout.uv[:, None] - places), 2), 1) < 4.5 * layout.cell

    def look(plane, candidates):
        p, J = plane(layout.uv[candidates]), plane.jacobian(layout.uv[candidates])
        border = FAR * layout.cell * np.sqrt(np.sum(J**2, 2))
        ok = np.all((p > border) & (p < np.array([w - 1, h - 1]) - border), 1) & (np.linalg.det(J) > 0)
        at = candidates[ok]
        return at, [centroid(raw, mask, a, b, layout.cell, full) for a, b in zip(p[ok], J[ok])]

    plane = PlaneMap(uv, xy, False)
    for candidates in (np.flatnonzero(beside), np.arange(len(layout.uv)), np.arange(len(layout.uv))):
        at, found = look(plane, candidates)
        hit = np.array([c is not None for c in found], bool)
        if hit.sum() < MIN_DOTS:
            return nothing("too_few_dots", misread=misread, markers={i: seen[i] for i in named})
        points = np.array([c.xy for c in found if c is not None])
        plane = PlaneMap(layout.uv[at[hit]], points, hit.sum() >= 40)
    good = [c for c in found if c is not None]
    ids = layout.ids[at]
    moment, peak = np.array([c.moment for c in good]), np.array([c.peak for c in good])
    burnt = np.array([c.saturated > 0 for c in good])
    # The shape a round dot should have, from the frame's own dots: blur is common to all.
    odd = (np.abs(moment / np.median(moment) - 1) > SHAPE) | (peak < 0.4 * np.median(peak))
    odd &= ~burnt
    keep = ~(burnt | odd)
    rejected = {"missing": ids[~hit].tolist(), "saturated": ids[hit][burnt].tolist(), "misshapen": ids[hit][odd].tolist()}
    faults = ["identity_conflict"] if keep.sum() + burnt.sum() < FOUND * len(ids) else ["overexposed"] if burnt.mean() > 0.5 else []
    revision = {(i - FIRST_CORNER) // 4 for i in named if i >= FIRST_CORNER}
    return Detection(ids[hit][keep], points[keep], np.array([c.sigma for c in good])[keep], peak[keep], (disc_center(plane.H, layout.uv[at], layout.dot / 2) - apply(plane.H, layout.uv[at]))[hit][keep], min(revision) if revision else None,
                     {i: seen[i] for i in named}, {k: v for k, v in rejected.items() if v}, misread, faults)


# ------------------------------------------------------- synthetic frames

@dataclass
class View:
    """A pinhole looking at the panel: `H` maps display pixels to image pixels,
    `k1` bends the wide lens about the frame center."""
    H: np.ndarray
    focal: float
    k1: float = 0.0

    def ideal(self, xy):
        c, u = self.center, (np.asarray(xy, float) - self.center) / self.focal
        v = u.copy()
        for _ in range(8):
            v = u / (1 + self.k1 * np.sum(v * v, -1, keepdims=True))
        return v * self.focal + c

    def bent(self, p):
        u = (p - self.center) / self.focal
        return u * (1 + self.k1 * np.sum(u * u, -1, keepdims=True)) * self.focal + self.center

    center = np.array([(SIZE[0] - 1) / 2, (SIZE[1] - 1) / 2])

    def discs(self, layout):
        """The true centroid of every dot's image."""
        if not self.k1:
            return disc_center(self.H, layout.uv, layout.dot / 2)
        a = np.arange(64) * 2 * math.pi / 64
        rho = (np.arange(12) + 0.5) / 12
        ring = np.stack([np.outer(np.sqrt(rho), np.cos(a)).ravel(), np.outer(np.sqrt(rho), np.sin(a)).ravel()], 1) * layout.dot / 2
        out = []
        for uv in layout.uv:
            X = (uv + ring) @ self.H[:, :2].T + self.H[:, 2]
            p = self.bent(X[:, :2] / X[:, 2:])
            jac = np.abs(X[:, 2]) ** -3.0          # image area of an equal area of the disc
            out.append((p * jac[:, None]).sum(0) / jac.sum())
        return np.array(out)

    def centers(self, layout):
        return self.bent(apply(self.H, layout.uv))


def look_at(layout, focal, distance, aim=(0, 0), yaw=0.0, pitch=0.0, roll=0.0, k1=0.0):
    """A camera `distance` from the display point `aim` (mm), the panel turned."""
    cy, sy, cp, sp, cr, sr = math.cos(yaw), math.sin(yaw), math.cos(pitch), math.sin(pitch), math.cos(roll), math.sin(roll)
    R = np.array([[cr, -sr, 0], [sr, cr, 0], [0, 0, 1]]) @ np.array([[1, 0, 0], [0, cp, -sp], [0, sp, cp]]) @ np.array([[cy, 0, sy], [0, 1, 0], [-sy, 0, cy]])
    p = layout.pitchMm
    D = np.array([[p, 0, -p * layout.width / 2 - aim[0]], [0, p, -p * layout.height / 2 - aim[1]], [0, 0, 1]])
    T = np.column_stack([R[:, 0], R[:, 1], [0, 0, distance]])
    K = np.array([[focal, 0, View.center[0]], [0, focal, View.center[1]], [0, 0, 1]])
    return View(K @ T @ D, focal, k1)


def panel(layout, gamma=2.2):
    """Emitted light per device pixel, dots drawn with 8 x 8 antialiasing."""
    image, r = np.zeros((layout.height, layout.width), np.float32), layout.dot / 2
    n = int(math.ceil(r)); s = (np.arange(16 * n) + 0.5) / 8 - n
    disc = (np.hypot(*np.meshgrid(s, s)) <= r).reshape(2 * n, 8, 2 * n, 8).mean((1, 3)) ** gamma
    for u, v in layout.uv.astype(int):
        image[v - n:v + n, u - n:u + n] = disc
    bits = cv2.aruco.getPredefinedDictionary(cv2.aruco.DICT_4X4_250)
    m = layout.module
    for i, c in layout.markers.items():
        code = np.pad(np.array(cv2.aruco.generateImageMarker(bits, i, 6)) > 0, 1, constant_values=True)
        x, y = (c - 4 * m).astype(int)
        image[y:y + 8 * m, x:x + 8 * m] = np.kron(code, np.ones((m, m)))
    return image


@dataclass
class Optics:
    blur: float = 0.7          # px, sigma
    level: float = 0.7         # a dot's peak over full scale
    dark: float = 0.02
    read: float = 0.004        # of full scale, one frame
    electrons: float = 10000   # full well
    frames: int = 4            # averaged
    stripes: bool = True       # green subpixels, resolved by a fovea
    supersample: int = 5
    halo: float = 0.0          # part of the light scattered around it, over `HALO` px


HALO = {"wide": 5.0, "fovea": 45.0}          # sigma: a dot's diameter


def render(view, layout, optics, rng, light=None, size=SIZE):
    """The raw frame in 0..1; only the pixels of `green_mask` carry the pattern."""
    light, s = panel(layout) if light is None else light, optics.supersample
    inverse, margin = np.linalg.inv(view.H), math.ceil(4 * optics.blur) + 1
    w, h = size[0] + 2 * margin, size[1] + 2 * margin
    offset = (np.arange(s) + 0.5) / s - 0.5
    xs = (np.arange(w)[:, None] - margin + offset).ravel() + (SIZE[0] - size[0]) // 2
    ys = (np.arange(h)[:, None] - margin + offset).ravel() + (SIZE[1] - size[1]) // 2
    image = np.empty((h, w), np.float32)
    size_px = np.linalg.norm(view.H[:2, 0] / view.H[2, 2])         # a panel pixel in camera pixels
    fine, step = size_px < 0.5, 1 / (s * size_px)
    smooth = cv2.blur(light, (3, 3)) if fine else light
    for row in range(h):
        x, y = np.meshgrid(xs, ys[row * s:row * s + s])
        p = np.stack([x.ravel(), y.ravel()], 1)
        uv = apply(inverse, view.ideal(p) if view.k1 else p)
        i = np.floor(uv).astype(int)
        inside = (i[:, 0] >= 0) & (i[:, 1] >= 0) & (i[:, 0] < layout.width) & (i[:, 1] < layout.height)
        value = np.zeros(len(uv), np.float32); value[inside] = smooth[i[inside, 1], i[inside, 0]]
        if optics.stripes and not fine:
            f = np.abs(uv - i - 0.5)               # a subpixel is 1/3 wide and 0.8 high, its edges averaged over a sample
            value *= 3.75 * np.clip((1 / 6 - f[:, 0]) / step + 0.5, 0, 1) * np.clip((0.4 - f[:, 1]) / step + 0.5, 0, 1)
        image[row] = value.reshape(s, w, s).mean((0, 2))
    if optics.blur:
        image = cv2.GaussianBlur(image, (0, 0), optics.blur)
    if optics.halo:
        scattered = cv2.GaussianBlur(image, (0, 0), HALO["wide" if view.focal == WIDE_F else "fovea"])
        image = (1 - optics.halo) * image + optics.halo * scattered
    image = image[margin:-margin, margin:-margin] * (optics.level - optics.dark) + optics.dark
    noise = np.sqrt((optics.read**2 + image / optics.electrons) / optics.frames)
    image = np.round((image + rng.normal(size=image.shape) * noise) * 4095 * optics.frames) / (4095 * optics.frames)
    return np.clip(image, 0, 1)


SHRINK = {"wide": 1.0, "fovea": 0.125}       # a marker then looks the same in both; at 1/4 the detector misses 8 % of whole markers


def trial(camera, distance, optics, seed, yaw=0.0, pitch=0.0, light=None, layout=None):
    """One frame at a random place: (detection, true centroids by id, view, raw)."""
    rng, layout = np.random.default_rng(seed), layout or fixture_layouts()[distance]
    if camera == "wide":
        view = look_at(layout, WIDE_F, distance + rng.uniform(-30, 30), rng.uniform(-60, 60, 2), yaw, pitch, rng.uniform(-0.03, 0.03), k1=-0.1)
    else:
        half = np.array([layout.width, layout.height]) * layout.pitchMm / 2 - np.array(SIZE) / 2 / FOVEA_F * distance
        view = look_at(layout, FOVEA_F, distance + rng.uniform(-30, 30), rng.uniform(-1, 1, 2) * half, yaw, pitch, rng.uniform(-0.1, 0.1))
    raw = render(view, layout, optics, rng, light)
    found = detect(raw, layout, green_mask(raw.shape), shrink=SHRINK[camera])
    return found, dict(zip(layout.ids.tolist(), view.discs(layout))), view, raw


CASES = {
    "wide 3 m": ("wide", 3000, Optics(), {}),
    "wide 1.5 m": ("wide", 1500, Optics(), {}),
    "wide 3 m, 30° yaw": ("wide", 3000, Optics(), dict(yaw=0.52)),
    "wide 3 m, sharp (0.4 px)": ("wide", 3000, Optics(blur=0.4), {}),
    "wide 3 m, one frame": ("wide", 3000, Optics(frames=1), {}),
    "wide 3 m, blur 1.2 px": ("wide", 3000, Optics(blur=1.2), {}),
    "fovea 3 m": ("fovea", 3000, Optics(blur=1.0), {}),
    "fovea 1.5 m": ("fovea", 1500, Optics(blur=1.0), {}),
    "fovea 1.5 m, 30° yaw": ("fovea", 1500, Optics(blur=1.0), dict(yaw=0.52)),
    "fovea 1.5 m, defocus 6 px": ("fovea", 1500, Optics(blur=6.0), {}),
    "fovea 3 m, dim, one frame": ("fovea", 3000, Optics(blur=1.0, level=0.15, frames=1), {}),
}


def hidden(layout):
    """The panel with every fifth dot dark."""
    light, r = panel(layout), layout.dot
    for u, v in layout.uv[::5].astype(int):
        light[v - r:v + r, u - r:u + r] = 0
    return light


def torn(layout):
    """The panel half way from one revision to the next."""
    other = Layout(layout.spec, layout.ids, layout.uv, {i + 4 * (i >= FIRST_CORNER): c for i, c in layout.markers.items()})
    light = panel(layout)
    light[:, layout.width // 2:] = panel(other)[:, layout.width // 2:]
    return light


SHARP, SOFT, TILT = Optics(), Optics(blur=1.0), {"30": 0.5236, "45": 0.7854}
PORT = {                       # camera, distance, optics, pose, light
    "wide-3m": ("wide", 3000, SHARP, {}, panel),
    "wide-1.5m": ("wide", 1500, SHARP, {}, panel),
    "fovea-3m": ("fovea", 3000, SOFT, {}, panel),
    "fovea-1.5m": ("fovea", 1500, SOFT, {}, panel),
    **{f"wide-3m-tilt-{a}": ("wide", 3000, SHARP, dict(yaw=t), panel) for a, t in TILT.items()},
    **{f"wide-1.5m-tilt-{a}": ("wide", 1500, SHARP, dict(yaw=t), panel) for a, t in TILT.items()},
    **{f"fovea-3m-tilt-{a}": ("fovea", 3000, SOFT, dict(yaw=t), panel) for a, t in TILT.items()},
    **{f"fovea-1.5m-tilt-{a}": ("fovea", 1500, SOFT, dict(yaw=t), panel) for a, t in TILT.items()},
    "wide-3m-hidden": ("wide", 3000, SHARP, {}, hidden),
    "fovea-1.5m-hidden": ("fovea", 1500, SOFT, {}, hidden),
    "wide-3m-bloom": ("wide", 3000, Optics(halo=0.05), {}, panel),
    "fovea-1.5m-bloom": ("fovea", 1500, Optics(blur=1.0, halo=0.05), {}, panel),
    "wide-3m-defocus": ("wide", 3000, Optics(blur=1.2), {}, panel),
    "fovea-1.5m-defocus": ("fovea", 1500, Optics(blur=6.0), {}, panel),
    "wide-3m-torn": ("wide", 3000, SHARP, {}, torn),
}
FULL = 4 * 4095                # a mean of four 12-bit frames, exactly


def write_case(folder, name, camera, distance, optics, pose, light, seed=3):
    layout = fixture_layouts()[distance]
    found, discs, view, raw = trial(camera, distance, optics, seed, light=light(layout), **pose)
    cv2.imwrite(str(folder / f"{name}.png"), np.round(raw * FULL).astype(np.uint16))
    file = cv2.FileStorage(str(folder / f"{name}.yml"), cv2.FILE_STORAGE_WRITE)
    centers = dict(zip(layout.ids.tolist(), view.centers(layout)))
    truth = np.array([np.concatenate([discs[i], centers[i]]) for i in found.ids]).reshape(-1, 4)
    for key, value in {
        "dot": float(layout.dot), "cell": float(layout.cell), "module": float(layout.module), "ids": layout.ids.astype(np.int32), "uv": layout.uv,
        "markerIds": np.array(list(layout.markers), np.int32), "markerUv": np.array(list(layout.markers.values())),
        "full": float(FULL), "markerScale": SHRINK[camera], "fault": (found.faults or [""])[0], "revision": -1 if found.revision is None else int(found.revision),
        "seen": np.array(sorted(found.markers), np.int32), "misread": np.array(found.misread, np.int32),
        "found": found.ids.astype(np.int32), "xy": found.xy, "shift": found.shift, "sigma": found.sigma, "peak": found.peak, "truth": truth,
        **{k: len(found.rejected.get(k, [])) for k in ("missing", "saturated", "misshapen")},
    }.items():
        if not (isinstance(value, np.ndarray) and value.size == 0):
            file.write(key, value)
    file.release()


def cases(folder):
    folder = pathlib.Path(folder); folder.mkdir(parents=True, exist_ok=True)
    for name, case in PORT.items():
        write_case(folder, name, *case)


def measure(name, trials, layout=None, light=None):
    camera, distance, optics, pose = CASES[name]
    layout = layout or fixture_layouts()[distance]
    light, errors, sigmas, wrong, lost, dots = panel(layout) if light is None else light, [], [], 0, 0, 0
    for seed in range(trials):
        d, truth, _, _ = trial(camera, distance, optics, seed, light=light, layout=layout, **pose)
        lost += bool(d.faults)
        if len(d.ids):
            e = d.xy - np.array([truth[i] for i in d.ids])
            wrong += int(np.sum(np.abs(e).max(1) > 1)); errors.append(e); sigmas.append(d.sigma); dots += len(e)
    e = np.concatenate(errors) if errors else np.zeros((1, 2))
    return {"errors": e, "rms": float(np.sqrt(np.mean(e**2))), "bias": np.mean(e, 0), "p99": float(np.percentile(np.linalg.norm(e, axis=1), 99)),
            "sigma": float(np.sqrt(np.mean(np.concatenate(sigmas) ** 2))) if sigmas else math.nan, "wrong": wrong, "lost": lost, "dots": dots, "trials": trials}


def report(trials):
    print(f"{'case':28}{'dots/frame':>11}{'rms px':>9}{'bias x':>9}{'bias y':>9}{'99 % px':>9}{'predicted':>10}{'wrong id':>9}{'lost':>5}")
    out = {}
    for name in CASES:
        m = out[name] = measure(name, trials)
        print(f"{name:28}{m['dots'] / trials:11.0f}{m['rms']:9.4f}{m['bias'][0]:9.4f}{m['bias'][1]:9.4f}{m['p99']:9.4f}{m['sigma']:10.4f}{m['wrong']:9d}{m['lost']:5d}", flush=True)
    return out


def screen(folder, trials, gamma=2.2):
    print(f"{'screenshot':32}{'case':14}{'raster rms':>11}{'browser rms':>12}{'difference':>11}{'bias x':>9}{'bias y':>9}{'wrong id':>9}{'lost':>5}")
    for picture in sorted(pathlib.Path(folder).glob("*.png")):
        layout = Layout.of(json.loads(picture.with_suffix(".json").read_text()))
        image = cv2.imread(str(picture))
        if image.shape[:2] != (layout.height, layout.width):
            raise SystemExit(f"{picture.name} is {image.shape[1]}x{image.shape[0]}, its layout {layout.width}x{layout.height}")
        shown = (image[..., 1] / 255).astype(np.float32) ** gamma
        for camera in ("wide", "fovea"):
            name = f"{camera} {layout.distanceMm / 1000:g} m"
            exact, browser = (measure(name, trials, layout, light) for light in (panel(layout, gamma), shown))
            same = exact["errors"].shape == browser["errors"].shape            # the same dots in the same noise
            apart = np.sqrt(np.mean((exact["errors"] - browser["errors"]) ** 2)) if same else math.nan
            print(f"{picture.stem:32}{name:14}{exact['rms']:11.4f}{browser['rms']:12.4f}{apart:11.4f}{browser['bias'][0]:9.4f}{browser['bias'][1]:9.4f}{browser['wrong']:9d}{browser['lost']:5d}", flush=True)


def figures(folder, trials):
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    folder = pathlib.Path(folder); folder.mkdir(parents=True, exist_ok=True)
    results = report(trials)
    shown = ("wide 3 m", "wide 1.5 m", "fovea 3 m", "fovea 1.5 m")
    fig, axes = plt.subplots(1, 4, figsize=(13, 3.4), sharey=True)
    for ax, name in zip(axes, shown):
        m = results[name]
        ax.hist(m["errors"].ravel() * 1e3, bins=np.linspace(-40, 40, 61), density=True, color="#2a78d6")
        ax.set_title(f"{name}\nrms {m['rms'] * 1e3:.1f}, bias {m['bias'][0] * 1e3:+.1f} / {m['bias'][1] * 1e3:+.1f}", fontsize=10, loc="left")
        ax.set_xlabel("Centroid error (1/1000 px)"); ax.spines[["top", "right", "left"]].set_visible(False); ax.set_yticks([])
    fig.tight_layout(); fig.savefig(folder / "detector-errors.png", dpi=150); plt.close(fig)
    for camera, distance in (("wide", 3000), ("fovea", 3000), ("wide", 1500), ("fovea", 1500)):
        d, _, _, raw = trial(camera, distance, Optics(blur=0.7 if camera == "wide" else 1.0), 3)
        image = np.clip(filled(raw, green_mask(raw.shape)) * 255 / 0.75, 0, 255).astype(np.uint8)
        cv2.imwrite(str(folder / f"frame-{camera}-{distance / 1000:g}m.png"), np.dstack([image * 0, image, image * 0]))


def main():
    a = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    a.add_argument("command", choices=("report", "figures", "cases", "screen")); a.add_argument("folder", nargs="?"); a.add_argument("--trials", type=int, default=4)
    o = a.parse_args()
    if o.command == "report":
        report(o.trials)
    elif not o.folder:
        a.error(f"{o.command} needs a folder")
    elif o.command == "cases":
        cases(o.folder)
    else:
        (screen if o.command == "screen" else figures)(o.folder, o.trials)


if __name__ == "__main__":
    main()
