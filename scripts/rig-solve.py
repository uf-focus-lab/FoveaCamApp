#!/usr/bin/env python3
# ------------------------------------------------------
# Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
# This source code is licensed under the MIT license.
# You may find the full license in project root directory.
# -------------------------------------------------------
"""One solve for the wide lens, both eyes, the target and the platform.

The numpy reference of docs/proposals/unified-calibration.md (2.1-2.7, 6). mm and
rad, x right, y down, z forward; the rig frame is the wide camera.

A dot X_t on the target reaches the rig frame at pose i of placement k by

    X = Rz(-roll) S(tilt axis, -tilt) S(pan axis, -pan) (R_k X_t + t_k) - play
    pan, tilt = commanded + gear(commanded) + error

and eye e, whose mirror folds the camera by M = (I - 2 n n')(I - 2 n0 n0'), by

    q = M' (R_e' (X - P_e) - 2 s n) - (ex, ey, -d)

A round dot of radius r is compared by its centroid: the point X moves to
X - r^2 / Z (z - (z . m) m), m the target's normal, before it is projected.

Unknowns shared by all frames are solved together; those of one pose (6) and of
its mirror visits (2 each) are eliminated pose by pose. Every prior and every dot
is Huber, so a slipped pose or a wrong dot pulls with a bounded force.

  rig-solve.py synth [--full]    recovery on synthetic captures of the plan's scenarios
  rig-solve.py wrong [FILE]      what a flaw the model lacks moves, and which check says so
  rig-solve.py run FILE          a captures.jsonl.gz of the app, solved again
  rig-solve.py golden FILE       vectors for the TypeScript port
"""
import argparse
import gzip
import importlib.util
import json
import math
import pathlib
import sys
import time
from dataclasses import dataclass, field

import numpy as np

EYES = ("L", "R")
SIZE = (1440, 1080)
CENTER = np.array(SIZE) / 2                     # the fovea's principal point
V_UNIT = 155.0                                  # T is a cubic of volts over this
HUBER = 2.5
DROP = 5.0                                      # sigma; dots beyond it leave once
SIGMA_FLOOR = 0.02                              # px
FULL_STEP = math.radians(1.8 / 6)
GEAR_HARMONICS = (1, 6)                         # joint pulley, motor pulley, per joint turn
HOLDOUT = 7                                     # one pose in this many is predicted, not fitted, unless its placement has no other
SPARES = 3                                      # an eye with fewer visits in a placement spares none
WIDE = ("f", "cx", "cy", "k1", "k2", "p1", "p2")
EYE = ("rx", "ry", "rz", "x", "y", "z", "f", "k", "incidence", "fold", "d", "ex", "ey", "s") + tuple(f"T{a}{m}" for a in "xy" for m in range(9))
AXES = ("pan.x", "pan.z", "pan.qx", "pan.qz", "tilt.y", "tilt.z", "tilt.qy", "tilt.qz")
GEAR = tuple(f"gear.{a}.{h}{f}" for a in ("pan", "tilt") for h in GEAR_HARMONICS for f in "sc")
Z_AXIS = np.array([0.0, 0.0, 1.0])

# name -> (start and prior mean, prior sigma). Broad: what the drawings say.
GAIN = V_UNIT * 1e-3 / 2                        # rad of mirror tilt at V_UNIT
INCIDENCE = math.radians(31)
DEFAULTS = {
    "wide.f": (3200, 100), "wide.cx": (720, 40), "wide.cy": (540, 40), "wide.k1": (-0.1, 0.3), "wide.k2": (0, 3), "wide.p1": (0, 0.01), "wide.p2": (0, 0.01),
    **{f"warp{m}": (0, 0.5) for m in range(7)},
    "pan.x": (0, 0.05), "pan.z": (0, 0.05), "pan.qx": (0, 100), "pan.qz": (-40, 100),
    "tilt.y": (0, 0.05), "tilt.z": (0, 0.05), "tilt.qy": (0, 100), "tilt.qz": (-40, 100),
    **{g: (0, 1.3e-3) for g in GEAR},
}
for _e, _side in zip(EYES, (-1, 1)):
    DEFAULTS.update({f"{_e}.{n}": v for n, v in {
        "rx": (0, 0.05), "ry": (0, 0.05), "rz": (0, 0.05), "x": (100 * _side, 30), "y": (0, 30), "z": (20, 30), "f": (28800, 900), "k": (0, 5),
        "incidence": (INCIDENCE, 0.1), "fold": (0 if _side < 0 else math.pi, 0.1), "d": (40, 20), "ex": (0, 1), "ey": (0, 1), "s": (0, 0.5),
        **{f"T{a}{m}": (0, 0.01) for a in "xy" for m in range(9)},
        "Tx0": (-_side * GAIN, 0.02), "Ty1": (-_side * GAIN, 0.02)}.items()})
POSE_SIGMA = np.array([0.3e-3, 0.3e-3, 0.05e-3, 0.05, 0.05, 0.05])       # pan, tilt, roll, play
FREE_POSE_SIGMA = np.array([1, 1, 1, 1e3, 1e3, 1e3])                     # no platform
VISIT_SIGMA = np.array([0.01e-3, 0.01e-3 / math.cos(INCIDENCE)])         # 0.02 mrad of gaze, as mirror tilt; measured on the rig

# What the runtime needs (plan 2.6). Parameters without a tolerance get no verdict.
TOLERANCE = {"wide.f": 1.6, "wide.cx": 1, "wide.cy": 1, "wide.k1": 5e-3, "wide.k2": 0.1, "wide.p1": 5e-4, "wide.p2": 5e-4}
for _e in EYES:
    TOLERANCE.update({f"{_e}.{n}": t for n, t in {"rx": 2e-4, "ry": 2e-4, "rz": 2e-4, "x": 1, "y": 1, "z": 1, "f": 14.4, "incidence": 2e-3, "fold": 2e-3,
                                                 "d": 1, "Tx0": GAIN * 1e-3, "Tx1": GAIN * 1e-3, "Ty0": GAIN * 1e-3, "Ty1": GAIN * 1e-3}.items()})
DERIVED_TOLERANCE = {"baseline": 1, "axis.offset": 1, "axis.nonorthogonality": 2e-4, "lever.x": 1, "lever.y": 1, "lever.z": 1}
MM = tuple(f"{e}.{n}" for e in EYES for n in ("x", "y", "z", "d", "ex", "ey", "s")) + tuple(f"warp{m}" for m in range(7)) + ("pan.qx", "pan.qz", "tilt.qy", "tilt.qz")


@dataclass
class Frame:
    """Dots of one camera at one pose; a board mounted apart is its own frame."""
    camera: str
    placement: int
    pose: int
    command: np.ndarray            # pan, tilt and, when the platform tells, roll
    points: np.ndarray             # mm on the target
    seen: np.ndarray               # px
    sigma: np.ndarray
    volts: np.ndarray | None = None
    visit: int = -1
    radius: float = 0.0            # of a dot, mm; 0 for a marker corner


@dataclass
class Capture:
    frames: list
    half: tuple = (298.9, 168.1)   # mm, half the panel: where the surface terms are 1
    scale: str = "display"         # or board, baseline, assumed
    baseline_mm: float | None = None
    platform: bool = True
    full_step: float | None = None # of the platform, rad; None when it does not tell

    def step(self):
        return max(self.full_step or 0, FULL_STEP)

    def pose_sigma(self):
        if not self.platform:
            return FREE_POSE_SIGMA
        angle = POSE_SIGMA[0] * self.step() / FULL_STEP
        return POSE_SIGMA if self.full_step is None else np.concatenate([[angle] * 3, POSE_SIGMA[3:]])


# ------------------------------------------------------------------ model

def skew(v):
    x, y, z = v
    return np.array([[0, -z, y], [z, 0, -x], [-y, x, 0]])


def turn(axis, angle):
    K = skew(axis)
    return np.eye(3) + math.sin(angle) * K + (1 - math.cos(angle)) * K @ K


def rotation(r):
    a = np.linalg.norm(r)
    return np.eye(3) + skew(r) if a < 1e-12 else turn(r / a, a)


def left_jacobian(r):
    """d rotation(r) X = -skew(R X) left_jacobian(r) dr."""
    a, K = np.linalg.norm(r), skew(r)
    if a < 1e-5:
        return np.eye(3) + K / 2 + K @ K / 6
    return np.eye(3) + (1 - math.cos(a)) / a**2 * K + (a - math.sin(a)) / a**3 * K @ K


def rotation_vector(R):
    v = np.array([R[2, 1] - R[1, 2], R[0, 2] - R[2, 0], R[1, 0] - R[0, 1]]) / 2
    s, c = np.linalg.norm(v), (np.trace(R) - 1) / 2
    return v if s < 1e-12 else v / s * math.atan2(s, c)


def surface(p, half):
    x, y = p[:, 0] / half[0], p[:, 1] / half[1]
    return np.stack([x * x, x * y, y * y, x**3, x * x * y, x * y * y, y**3], 1)


def monomials(v):
    x, y = np.asarray(v, float).T / V_UNIT
    return np.stack([x, y, x * x, x * y, y * y, x**3, x * x * y, x * y * y, y**3], -1)


def axis_of(x0, a, b, order):
    """The unit vector along (1, a, b) or (a, 1, b), and its derivatives in a, b."""
    v = np.array([x0, a, b])[order]
    n = np.linalg.norm(v); e = v / n
    D = (np.eye(3) - np.outer(e, e)) / n
    return e, D[:, [order.index(1), order.index(2)]]


class Model:
    """Where each shared unknown sits in the vector, and the projection."""

    def __init__(self, placements, half):
        self.names = [f"wide.{n}" for n in WIDE] + [f"{e}.{n}" for e in EYES for n in EYE] + [f"warp{m}" for m in range(7)]
        self.names += list(AXES) + list(GEAR) + [f"target{k}.{n}" for k in range(placements) for n in ("rx", "ry", "rz", "x", "y", "z")]
        self.at = {n: i for i, n in enumerate(self.names)}
        self.placements, self.half = placements, half
        self.lift = 0.0                              # mm, the whole panel off its surface: what the panel map differentiates by
        self.slices = {"wide": self.of("wide.f", 7), "warp": self.of("warp0", 7), "axes": self.of("pan.x", 8), "gear": self.of(GEAR[0], 8),
                       **{e: self.of(f"{e}.rx", len(EYE)) for e in EYES}, **{k: self.of(f"target{k}.rx", 6) for k in range(placements)}}

    def of(self, first, n):
        i = self.at[first]
        return slice(i, i + n)

    def columns(self, f):
        """The shared unknowns a frame depends on."""
        parts = [self.slices[k] for k in ("wide" if f.camera == "C" else f.camera, "warp", "axes", "gear", f.placement)]
        return np.concatenate([np.arange(s.start, s.stop) for s in parts])

    def start(self):
        d = {**DEFAULTS, **{f"target{k}.{n}": (0, 1 if n[0] == "r" else 1e4) for k in range(self.placements) for n in ("rx", "ry", "rz", "x", "y", "z")}}
        return np.array([d[n][0] for n in self.names], float), np.array([d[n][1] for n in self.names], float)

    def platform(self, x, command, pose):
        """The three turns of one pose: rotations, and what their derivatives need."""
        a, g = x[self.slices["axes"]], x[self.slices["gear"]]
        ep, dep = axis_of(1.0, a[0], a[1], [1, 0, 2]); et, det = axis_of(1.0, a[4], a[5], [0, 1, 2])
        trig = [np.array([f for h in GEAR_HARMONICS for f in (math.sin(h * c), math.cos(h * c) - 1)]) for c in command[:2]]
        pan, tilt = command[0] + trig[0] @ g[:4] + pose[0], command[1] + trig[1] @ g[4:] + pose[1]
        return {"ep": ep, "dep": dep, "et": et, "det": det, "qp": np.array([a[2], 0, a[3]]), "qt": np.array([0, a[6], a[7]]), "trig": trig,
                "pan": pan, "tilt": tilt, "Rp": turn(ep, -pan), "Rt": turn(et, -tilt), "Rz": turn(Z_AXIS, -(pose[2] + (command[2] if len(command) > 2 else 0)))}

    def eye(self, x, e, volts, visit):
        """The folding rotation and the mirror normal, with derivatives in the
        incidence, the fold and the two tilts."""
        p = dict(zip(EYE, x[self.slices[e]])); T = x[self.slices[e]][-18:].reshape(2, 9)
        m = monomials(volts)
        ty, tx = m @ T[0] + visit[0], m @ T[1] + visit[1]
        sy, cy, sx, cx = math.sin(ty), math.cos(ty), math.sin(tx), math.cos(tx)
        Rf = turn(Z_AXIS, p["fold"]); B = Rf @ turn(np.array([0.0, 1, 0]), p["incidence"])
        n0, n = B[:, 2], B @ np.array([sy, sx * cy, cx * cy])
        flat, tilted = np.eye(3) - 2 * np.outer(n0, n0), np.eye(3) - 2 * np.outer(n, n)
        zero, hinge = np.zeros(3), Rf[:, 1]
        moves = [(np.cross(hinge, n0), np.cross(hinge, n)), (np.cross(Z_AXIS, n0), np.cross(Z_AXIS, n)),
                 (zero, B @ np.array([cy, -sx * sy, -cx * sy])), (zero, B @ np.array([0, cx * cy, -sx * cy]))]
        dM = [-2 * (np.outer(dn, n) + np.outer(n, dn)) @ flat - 2 * tilted @ (np.outer(d0, n0) + np.outer(n0, d0)) for d0, dn in moves]
        return p, m, tilted @ flat, n, dM, [dn for _, dn in moves]

    def unmodelled_height(self, points):
        return self.lift

    def project(self, x, f, pose, visit, derivatives=True):
        """Pixels of a frame's dots; J by the shared unknowns of `columns`, by the
        pose and by the visit."""
        N = len(f.points); W = surface(f.points, self.half)
        Xt = np.column_stack([f.points, W @ x[self.slices["warp"]] + self.unmodelled_height(f.points)])
        rk, tk = x[self.slices[f.placement]][:3], x[self.slices[f.placement]][3:]
        Rk, P = rotation(rk), self.platform(x, f.command, pose)
        turned = Xt @ Rk.T
        y1 = turned + tk - P["qp"]; r1 = y1 @ P["Rp"].T
        y2 = r1 + P["qp"] - P["qt"]; r2 = y2 @ P["Rt"].T
        X = (r2 + P["qt"]) @ P["Rz"].T - pose[3:]
        normal = P["Rz"] @ P["Rt"] @ P["Rp"] @ Rk[:, 2]
        if f.camera == "C":
            to_camera, q = np.eye(3), X
        else:
            p, m, M, n, dM, dn = self.eye(x, f.camera, f.volts, visit)
            Re = rotation(np.array([p["rx"], p["ry"], p["rz"]]))
            to_camera = M.T @ Re.T
            Y = (X - [p["x"], p["y"], p["z"]]) @ Re
            lifted = Y - 2 * p["s"] * n
            q = lifted @ M - [p["ex"], p["ey"], -p["d"]]
        if f.radius:
            m3 = to_camera @ normal
            q = q - f.radius**2 / q[:, 2:] * (Z_AXIS - m3[2] * m3)      # its own derivative is 1e-4 of the rest
        u, v, iz = q[:, 0] / q[:, 2], q[:, 1] / q[:, 2], 1 / q[:, 2]
        r = u * u + v * v
        if f.camera == "C":
            F, cx, cy, k1, k2, p1, p2 = x[self.slices["wide"]]
            g = 1 + k1 * r + k2 * r * r
            a, b = u * g + 2 * p1 * u * v + p2 * (r + 2 * u * u), v * g + p1 * (r + 2 * v * v) + 2 * p2 * u * v
            pixel = np.stack([F * a + cx, F * b + cy], 1)
        else:
            F, k = p["f"], p["k"]; g = 1 + k * r
            pixel = F * np.stack([u * g, v * g], 1) + CENTER
        if not derivatives:
            return pixel
        if f.camera == "C":
            h = k1 + 2 * k2 * r
            au, av, bv = g + 2 * u * u * h + 2 * p1 * v + 6 * p2 * u, 2 * u * v * h + 2 * p1 * u + 2 * p2 * v, g + 2 * v * v * h + 6 * p1 * v + 2 * p2 * u
        else:
            au, av, bv = g + 2 * u * u * k, 2 * u * v * k, g + 2 * v * v * k
        D = np.empty((N, 2, 3))                                          # d pixel / d q
        D[:, 0, 0], D[:, 0, 1], D[:, 0, 2] = F * au * iz, F * av * iz, -F * (au * u + av * v) * iz
        D[:, 1, 0], D[:, 1, 1], D[:, 1, 2] = F * av * iz, F * bv * iz, -F * (av * u + bv * v) * iz
        # Each stage's derivative is a point derivative carried on to the pixel.
        D3 = D @ to_camera; D2 = D3 @ P["Rz"]; D1 = D2 @ P["Rt"]; D0 = D1 @ P["Rp"]
        by = lambda d, points: np.einsum("nij,nj->ni", d, points)
        about = lambda d, points: np.cross(points[:, None], d)           # d . (w x points) = (points x d) . w
        J = np.empty((N, 2, len(WIDE) if f.camera == "C" else len(EYE)))
        if f.camera == "C":
            zero, one = np.zeros(N), np.ones(N)
            J[:, 0] = np.stack([a, one, zero, F * u * r, F * u * r * r, 2 * F * u * v, F * (r + 2 * u * u)], 1)
            J[:, 1] = np.stack([b, zero, one, F * v * r, F * v * r * r, F * (r + 2 * v * v), 2 * F * u * v], 1)
        else:
            J[:, :, 0:3] = -about(D3, X - [p["x"], p["y"], p["z"]]) @ left_jacobian(np.array([p["rx"], p["ry"], p["rz"]]))
            J[:, :, 3:6] = -D3
            J[:, :, 6] = np.stack([u * g, v * g], 1); J[:, :, 7] = F * np.stack([u * r, v * r], 1)
            moved = [by(D, lifted @ dm - 2 * p["s"] * (M.T @ d)) for dm, d in zip(dM, dn)]
            J[:, :, 8], J[:, :, 9] = moved[0], moved[1]
            J[:, :, 10], J[:, :, 11], J[:, :, 12] = D[:, :, 2], -D[:, :, 0], -D[:, :, 1]
            J[:, :, 13] = D @ (-2 * M.T @ n)
            J[:, :, 14:23], J[:, :, 23:32] = moved[2][:, :, None] * m, moved[3][:, :, None] * m
        warp = (D0 @ Rk[:, 2])[:, :, None] * W[:, None]

        def line(d, e, de, R, angle, y, rotated, q_axes):
            """By the direction, the foot and the angle of one axis."""
            s, c = math.sin(-angle), math.cos(-angle)
            tip = [by(d, np.cross(k, y) * s + (np.outer(y @ e, k) + np.outer(y @ k, e)) * (1 - c)) for k in de.T]
            foot = d @ (np.eye(3) - R)[:, q_axes]
            return np.concatenate([np.stack(tip, 2), foot], 2), by(d, np.cross(rotated, e))
        pan, dpan = line(D1, P["ep"], P["dep"], P["Rp"], P["pan"], y1, r1, [0, 2])
        tilt, dtilt = line(D2, P["et"], P["det"], P["Rt"], P["tilt"], y2, r2, [1, 2])
        gear = np.concatenate([dpan[:, :, None] * P["trig"][0], dtilt[:, :, None] * P["trig"][1]], 2)
        place = np.concatenate([about(D0, turned) @ left_jacobian(rk), D0], 2)
        shared = np.concatenate([J, warp, pan, tilt, gear, place], 2)
        droll = by(D3, np.cross(X + pose[3:], Z_AXIS))
        by_pose = np.concatenate([np.stack([dpan, dtilt, droll], 2), -D3], 2)
        return pixel, shared, by_pose, None if f.camera == "C" else np.stack(moved[2:], 2)


# ----------------------------------------------------------- least squares

def huber(s, k):
    """(cost, weight) of normalized residuals."""
    small = s <= k
    return np.where(small, s * s / 2, k * s - k * k / 2 if math.isfinite(k) else 0), np.where(small, 1, k / np.maximum(s, 1e-300) if math.isfinite(k) else 1)


class Problem:
    """The normal equations of a capture, its poses eliminated."""

    def __init__(self, model, capture, prior, pose_sigma):
        self.model, self.capture, self.prior = model, capture, prior
        self.pose_sigma = pose_sigma
        self.frames = capture.frames
        self.visits = {}                            # pose -> its visit indices
        for f in self.frames:
            self.visits.setdefault(f.pose, set())
            if f.visit >= 0:
                self.visits[f.pose].add(f.visit)
        self.visits = {p: sorted(v) for p, v in sorted(self.visits.items())}
        self.used = [np.ones(len(f.points), bool) for f in self.frames]
        self.iterations = 0

    def zero(self):
        return {p: np.zeros(6) for p in self.visits}, {v: np.zeros(2) for vs in self.visits.values() for v in vs}

    def residuals(self, x, poses, visits, frames=None):
        """Normalized distance of every dot."""
        out = []
        for f in frames or self.frames:
            uv = self.model.project(x, f, poses[f.pose], visits.get(f.visit), False)
            out.append(np.linalg.norm(f.seen - uv, axis=1) / np.maximum(f.sigma, SIGMA_FLOOR))
        return out

    def cost(self, x, poses, visits, k, cameras):
        total = np.sum(((x - self.prior[0])[self.free] / self.prior[1][self.free]) ** 2) / 2
        for f, used in zip(self.frames, self.used):
            if f.camera in cameras:
                total += huber(self.residuals(x, poses, visits, [f])[0][used], k)[0].sum()
        for p, vs in self.visits.items():
            total += huber(np.abs(poses[p]) / self.pose_sigma, HUBER)[0].sum() + sum(huber(np.abs(visits[v]) / VISIT_SIGMA, HUBER)[0].sum() for v in vs)
        return total

    def normal(self, x, poses, visits, k, cameras, move_poses, exact=False, only=None):
        """(H, g) of the free shared unknowns, and per pose (H, cross, g). `exact`
        takes the curvature of the Huber cost, which near the minimum converges at
        once; elsewhere the reweighted one, which is larger, is safer. `only`: the
        poses that count."""
        S = len(x)
        H, g = np.zeros((S, S)), np.zeros(S)
        blocks = {p: (np.zeros((6 + 2 * len(v),) * 2), np.zeros((6 + 2 * len(v), S)), np.zeros(6 + 2 * len(v))) for p, v in self.visits.items()}
        for f, used in zip(self.frames, self.used):
            if f.camera not in cameras or not used.any() or (only is not None and f.pose not in only):
                continue
            uv, J, Jp, Jv = self.model.project(x, f, poses[f.pose], visits.get(f.visit))
            sigma = np.maximum(f.sigma, SIGMA_FLOOR); r = (f.seen - uv) / sigma[:, None]
            far = np.linalg.norm(r, axis=1); w = np.sqrt(huber(far, k)[1]) * used
            m, local = J.shape[2], Jp if Jv is None else np.concatenate([Jp, Jv], 2)
            A = np.concatenate([J, local], 2) * (w / sigma)[:, None, None]
            h = np.einsum("nki,nk->i", A, r * w[:, None])
            out = np.flatnonzero(far > (k if exact else math.inf))      # beyond the limit the cost is straight along r
            along = r[out] / far[out, None]
            A[out] -= along[:, :, None] * np.einsum("nk,nki->ni", along, A[out])[:, None]
            A = A.reshape(-1, A.shape[2]); N = A.T @ A
            c = self.model.columns(f)
            H[np.ix_(c, c)] += N[:m, :m]; g[c] += h[:m]
            Hp, C, gp = blocks[f.pose]
            at = np.arange(6) if Jv is None else np.r_[0:6, (6 + 2 * self.visits[f.pose].index(f.visit)) + np.arange(2)]
            Hp[np.ix_(at, at)] += N[m:, m:]; C[np.ix_(at, c)] += N[m:, :m]; gp[at] += h[m:]
        i = np.flatnonzero(self.free)
        H, g = H[np.ix_(i, i)], g[i] - (x - self.prior[0])[i] / self.prior[1][i] ** 2
        H[np.diag_indices(len(i))] += 1 / self.prior[1][i] ** 2
        solved = {}
        for p, (Hp, C, gp) in blocks.items():
            value = np.concatenate([poses[p]] + [visits[v] for v in self.visits[p]])
            sigma = np.concatenate([self.pose_sigma] + [VISIT_SIGMA] * len(self.visits[p]))
            w = huber(np.abs(value) / sigma, HUBER)[1] / sigma**2
            Hp[np.diag_indices(len(gp))] += w
            if move_poses:
                solved[p] = (Hp, C[:, i], gp - w * value)
        return H, g, solved

    def reduce(self, H, g, blocks):
        """Schur complement: the shared step's equations, and what gives each pose's."""
        H, g, back = H.copy(), g.copy(), {}
        for p, (Hp, C, gp) in blocks.items():
            solved = np.linalg.solve(Hp, np.column_stack([C, gp]))
            H -= C.T @ solved[:, :-1]; g -= C.T @ solved[:, -1]; back[p] = solved
        return (H + H.T) / 2, g, back

    def fit(self, x, poses, visits, free, k=HUBER, cameras="CLR", move_poses=True, tolerance=1e-7, limit=60, exact=False):
        """Gauss-Newton; a step that raises the cost is halved (the priors keep the
        equations definite, so its direction is always downhill). Converged when no
        unknown moves by more than `tolerance` of its own conditional sigma, or when
        tiny steps stop shrinking: that is rounding."""
        self.free = free & (self.prior[1] > 0)
        i, cost, last = np.flatnonzero(self.free), self.cost(x, poses, visits, k, cameras), math.inf
        for _ in range(limit):
            self.iterations += 1
            H, g, blocks = self.normal(x, poses, visits, k, cameras, move_poses, exact)
            A, b, back = self.reduce(H, g, blocks)
            w = 1 / np.sqrt(np.diag(A))
            step = w * np.linalg.solve(A * w[:, None] * w, w * b)
            local = {p: solved[:, -1] - solved[:, :-1] @ step for p, solved in back.items()}
            moved = max([np.max(np.abs(step) * np.sqrt(np.diag(H)), initial=0)] + [np.max(np.abs(d) * np.sqrt(np.diag(blocks[p][0]))) for p, d in local.items()])
            good, last = moved < tolerance or last / 2 < moved < 1e-4, moved
            for t in 0.5 ** np.arange(12):
                x2 = x.copy(); x2[i] += t * step
                poses2, visits2 = dict(poses), dict(visits)
                for p, d in local.items():
                    poses2[p] = poses[p] + t * d[:6]
                    visits2.update({v: visits[v] + t * d[6 + 2 * n:8 + 2 * n] for n, v in enumerate(self.visits[p])})
                new = self.cost(x2, poses2, visits2, k, cameras)
                if new <= cost * (1 + 1e-12):
                    break
            else:
                return x, poses, visits, good
            x, poses, visits, cost = x2, poses2, visits2, new
            if good:
                return x, poses, visits, True
        return x, poses, visits, False

    def settle(self, x, poses, visits, free, cameras="CLR", move_poses=True):
        """Least squares, then Huber with a limit that follows the median residual
        down: a limit far below the residuals of a rough start would only crawl."""
        k = math.inf
        while True:
            x, poses, visits, good = self.fit(x, poses, visits, free, k, cameras, move_poses, 0.1, 12)
            if k == HUBER or not move_poses:         # with the poses fixed the mirror's own error is the residual
                return x, poses, visits, good
            r = np.concatenate([r[u] for r, u, f in zip(self.residuals(x, poses, visits), self.used, self.frames) if f.camera in cameras])
            k = max(HUBER, min(3 * float(np.median(r)), k / 2))

    def finish(self, x, poses, visits, free):
        x, poses, visits, _ = self.fit(x, poses, visits, free, tolerance=1e-2)
        return self.fit(x, poses, visits, free, exact=True)

    def covariance(self, x, poses, visits):
        """Of the shared unknowns; zero rows for the frozen ones."""
        H, g, blocks = self.normal(x, poses, visits, HUBER, "CLR", True)
        A, _, _ = self.reduce(H, g, blocks)
        w = 1 / np.sqrt(np.diag(A)); i = np.flatnonzero(self.free)
        C = np.zeros((len(x),) * 2); C[np.ix_(i, i)] = np.linalg.inv(A * w[:, None] * w) * w[:, None] * w
        return C


# ---------------------------------------------------- is the model the rig's?

DISAGREE = 5.0                                  # sigma
CHANCE = 3.0                                    # what the largest of all comparisons reaches without a flaw


def halves(problem):
    """Name -> the poses of one half. What the model leaves out pulls the halves apart."""
    at = {f.pose: f for f in reversed(problem.frames)}
    placement = {p: f.placement for p, f in at.items()}
    middle = {k: np.median([p for p in at if placement[p] == k]) for k in set(placement.values())}
    out = {"near": {p for p in at if placement[p] == 0}, "early": {p for p in at if p <= middle[placement[p]]},
           "left": {p for p, f in at.items() if f.command[0] < 0}, "up": {p for p, f in at.items() if f.command[1] < 0}}
    return {n: h for n, h in out.items() if min(len(h), len(at) - len(h)) >= 4}


def disagreements(problem, x, poses, visits, cov):
    """Per half and its complement: how far the shared unknowns move when only it is
    fitted (one linear step), and the covariance of that move."""
    i, out = np.flatnonzero(problem.free), []
    for name, half in halves(problem).items():
        for side in (half, set(poses) - half):
            H, g, blocks = problem.normal(x, poses, visits, HUBER, "CLR", True, only=side)
            A, b, _ = problem.reduce(H, g, blocks)
            w = 1 / np.sqrt(np.diag(A)); own = np.linalg.inv(A * w[:, None] * w) * w[:, None] * w
            move, C = np.zeros(len(x)), -cov
            move[i] = own @ b; C[np.ix_(i, i)] += own
            out.append((name, move, C))
    return out


def spread(moves, cov, gradient):
    """The largest move of one quantity that chance does not explain: (move, in sigma, half)."""
    worst, floor = (0.0, 0.0, None), 1e-2 * (gradient @ cov @ gradient)
    for name, move, C in moves:
        d = abs(gradient @ move); z = d / math.sqrt(max(gradient @ C @ gradient, floor))
        if z > DISAGREE and d > worst[0]:
            worst = float(d), float(z), name
    return worst


def leftover(cells, least=20):
    """(rms beyond noise, mean chi square) of cells of (information, information x mean)."""
    cells = [(a, b) for a, b in cells.values() if a > 0]
    if len(cells) < least:
        return 0.0, 1.0
    a, b = np.array([c[0] for c in cells]), np.array([np.atleast_1d(c[1]) for c in cells])
    each = np.mean((b / a[:, None]) ** 2, 1)
    return math.sqrt(max(np.mean(each - 1 / a), 0)), float(np.mean(each * a))


def residual_maps(problem, x, poses, visits):
    """What stays in the same place: on the wide sensor (px, 90 px cells) and on the
    panel (mm of height, 32 x 18 cells). Each cell: (information, sum)."""
    model, sensor, panel = problem.model, {}, {}
    for f, used in zip(problem.frames, problem.used):
        pose, visit = poses[f.pose], visits.get(f.visit)
        uv = model.project(x, f, pose, visit, False)
        model.lift = 1.0; by_height = model.project(x, f, pose, visit, False) - uv; model.lift = 0.0
        w = used / np.maximum(f.sigma, SIGMA_FLOOR) ** 2; e = f.seen - uv
        cell = np.floor(f.points / model.half * [16, 9]).astype(int)
        for c, a, b in zip(map(tuple, cell.tolist()), w * np.sum(by_height**2, 1), w * np.sum(by_height * e, 1)):
            n = panel.setdefault(c, [0.0, 0.0]); n[0] += a; n[1] += b
        if f.camera == "C":
            for c, a, b in zip(map(tuple, (f.seen // 90).astype(int).tolist()), w, w[:, None] * e):
                n = sensor.setdefault(c, [0.0, np.zeros(2)]); n[0] += a; n[1] += b
    panel = {c: n for c, n in panel.items() if n[0] > 1 / 0.05**2}                  # known to 0.05 mm
    sensor = {c: n for c, n in sensor.items() if n[0] > 1 / 0.02**2}                # to 0.02 px
    return sensor, panel


def backlash(problem, poses, slipped):
    """(value, sigma), rad: the platform's error arriving from below minus from above, of the worse axis."""
    command, order, worst = {f.pose: f.command for f in problem.frames}, sorted(poses), (0.0, 0.0)
    for axis in (0, 1):
        came = {1: [], -1: []}
        for before, p in zip(order, order[1:]):
            step = command[p][axis] - command[before][axis]
            if abs(step) > 1e-3 and p not in slipped:
                came[1 if step > 0 else -1].append(poses[p][axis])
        if min(len(v) for v in came.values()) >= 4:
            value = np.mean(came[1]) - np.mean(came[-1]); sigma = math.sqrt(sum(np.var(v) / (len(v) - 1) for v in came.values()))
            if abs(value) > abs(worst[0]):
                worst = float(value), sigma
    return worst


def mirror_errors(problem, x, visits):
    """Per eye: relative gain change over the capture (value, sigma), and the rms of
    the visits' errors in their prior sigma."""
    order = sorted(problem.visits); middle, length = (order[0] + order[-1]) / 2, max(order[-1] - order[0], 1)
    out = {}
    for e in EYES:
        T = x[problem.model.slices[e]][-18:].reshape(2, 9); a = b = s = n = 0.0
        for f in problem.frames:
            if f.camera == e:
                v = visits[f.visit] / VISIT_SIGMA; tilt = T @ monomials(f.volts) * (f.pose - middle) / length / VISIT_SIGMA
                a += tilt @ tilt; b += tilt @ v; s += v @ v; n += 2
        out[e] = {"drift": (float(b / a), 1 / math.sqrt(a)) if a > 0 else (0.0, 0.0), "rms": math.sqrt(s / n) if n else 0.0}
    return out


# ------------------------------------------------------------ first values

def plane_pose(f, lens):
    """Pose of the target in the camera from one wide frame, by its homography."""
    F, cx, cy = lens
    s = f.points / 200.0; d = (f.seen - [cx, cy]) / F
    o, z = np.ones(len(s)), np.zeros(len(s))
    A = np.concatenate([np.stack([s[:, 0], s[:, 1], o, z, z, z, -d[:, 0] * s[:, 0], -d[:, 0] * s[:, 1], -d[:, 0]], 1),
                        np.stack([z, z, z, s[:, 0], s[:, 1], o, -d[:, 1] * s[:, 0], -d[:, 1] * s[:, 1], -d[:, 1]], 1)])
    keep = np.ones(len(s), bool)
    for _ in range(12):                              # reweighted: a wrong dot must not tilt the plane
        H = np.linalg.svd(A * np.r_[keep, keep][:, None], full_matrices=False)[2][-1].reshape(3, 3)
        q = s @ H[:, :2].T + H[:, 2]
        miss = np.linalg.norm(q[:, :2] / q[:, 2:] - d, axis=1)
        keep = 1 / np.maximum(miss, max(np.median(miss), 1e-6))
        keep = keep / keep.max()
    H = H @ np.diag([1 / 200.0, 1 / 200.0, 1])
    H = H / (np.linalg.norm(H[:, 0]) + np.linalg.norm(H[:, 1])) * 2 * np.sign(H[2, 2])
    a, b = H[:, 0], H[:, 1]
    U, _, Vt = np.linalg.svd(np.column_stack([a, b, np.cross(a, b)]))
    return U @ np.diag([1, 1, np.linalg.det(U @ Vt)]) @ Vt, H[:, 2]


def first_poses(model, capture, x, poses, prior):
    """The target of each placement from its most central wide frame; without a
    platform also every pose, against that one."""
    central = {}
    for f in capture.frames:
        if f.camera == "C" and len(f.points) >= 4:
            best = central.get(f.placement)
            if best is None or (np.linalg.norm(f.command[:2]), f.pose) < (np.linalg.norm(best.command[:2]), best.pose):
                central[f.placement] = f
    missing = [k for k in range(model.placements) if k not in central]
    if missing:
        raise ValueError(f"no_dots: no wide view of placement {missing[0]}")
    lens = x[:3]
    base = {}
    for k, f in central.items():
        R, t = plane_pose(f, lens)
        P = model.platform(x, f.command, np.zeros(6))
        base[k] = P["Rp"].T @ P["Rt"].T @ R, P["Rp"].T @ (P["Rt"].T @ (t - P["qt"]) + P["qt"] - P["qp"]) + P["qp"]
        s = model.slices[k]; x[s] = prior[0][s] = np.concatenate([rotation_vector(base[k][0]), base[k][1]])
    if not capture.platform:
        poses.update({f.pose: hand_held(model, f, x) for f in capture.frames if f.camera == "C"})


def hand_held(model, f, x):
    """The six numbers of a pose without a platform, from its wide frame."""
    R, t = plane_pose(f, x[:3]); target = x[model.slices[f.placement]]
    M = R @ rotation(target[:3]).T                   # Rz(-roll) Rx(-tilt) Ry(-pan)
    pan, tilt, roll = math.atan2(M[2, 0], M[2, 2]), math.asin(np.clip(-M[2, 1], -1, 1)), math.atan2(M[0, 1], M[1, 1])
    return np.concatenate([[pan, tilt, roll], M @ target[3:] - t])


# ------------------------------------------------------------------ result

def between(x, model):
    """Quantities the operator knows by name, from the shared unknowns."""
    g = lambda n: x[model.at[n]]
    ep, _ = axis_of(1.0, g("pan.x"), g("pan.z"), [1, 0, 2]); et, _ = axis_of(1.0, g("tilt.y"), g("tilt.z"), [0, 1, 2])
    qp, qt = np.array([g("pan.qx"), 0, g("pan.qz")]), np.array([0, g("tilt.qy"), g("tilt.qz")])
    n = np.cross(ep, et)
    a, b, _ = np.linalg.solve(np.column_stack([ep, -et, n]), qt - qp)
    center = (qp + a * ep + qt + b * et) / 2         # nearest point of the two axes
    out = {"baseline": np.linalg.norm([g(f"R.{k}") - g(f"L.{k}") for k in "xyz"]), "axis.offset": (qt - qp) @ n / np.linalg.norm(n),
           "axis.nonorthogonality": math.pi / 2 - math.acos(ep @ et), **{f"lever.{k}": -v for k, v in zip("xyz", center)}}
    for k in range(model.placements):
        out[f"target{k}.distance"] = np.linalg.norm(x[model.slices[k]][3:] - center)
    return out


VERDICTS = ("pinned", "weak", "unobservable")


def verdict(sigma, tolerance):
    return "pinned" if sigma <= tolerance else "weak" if sigma <= 10 * tolerance else "unobservable"


@dataclass
class Solution:
    model: Model
    x: np.ndarray
    cov: np.ndarray
    poses: dict
    visits: dict
    verdicts: dict
    derived: dict                  # name -> (value, sigma)
    faults: list
    slipped: list                  # poses whose platform angle is off by half a full step or more
    dropped: list                  # per frame, the dots that left
    holdout: dict
    problem: Problem
    checks: dict                   # what the model may lack: see `solve`
    seconds: float = 0.0
    rms: float = 0.0               # of the used dots, normalized

    def value(self, name):
        return float(self.x[self.model.at[name]])

    def sigma(self, name):
        i = self.model.at[name]
        return math.sqrt(max(self.cov[i, i], 0))


def stages(model):
    """What each stage frees: (free, cameras, poses move). The eyes start alone,
    against the poses the wide camera found."""
    eyes = np.array([n.startswith(("L.", "R.")) for n in model.names])
    first = np.array([n[2:] in ("rx", "ry", "rz", "x", "y", "z", "f", "Tx0", "Tx1", "Ty0", "Ty1") for n in model.names])
    return [(~eyes, "C", True), (eyes & first, "LR", False), (np.ones(len(eyes), bool), "CLR", True)]


def scaled(model, x, baseline):
    """Every length times what makes the pivots `baseline` apart: (x, its derivative, the factor)."""
    r, l = (np.array([model.at[f"{e}.{k}"] for k in "xyz"]) for e in "RL")
    v = x[r] - x[l]; b = np.linalg.norm(v); s = baseline / b
    mm = np.array([n in MM or (n.startswith("target") and n[-2] == "." and n[-1] in "xyz") for n in model.names])
    J = np.diag(np.where(mm, s, 1.0))
    J[np.ix_(mm, r)] -= np.outer(x[mm], v) * s / b**2; J[np.ix_(mm, l)] += np.outer(x[mm], v) * s / b**2
    return np.where(mm, s, 1.0) * x, J, s


def solve(capture, previous=None, hold_out=True):
    """The whole solve. `previous`: the record in force; what this capture leaves
    weak or unobservable is held at its value and sigma. Raises `no_dots`."""
    began = time.perf_counter()
    model = Model(1 + max(f.placement for f in capture.frames), capture.half)
    x, sigma = model.start()
    if not capture.platform:
        sigma[[model.at[n] for n in AXES + GEAR]] = 0
        for k in range(model.placements):
            sigma[model.slices[k]] = 0
        x[[model.at["pan.qz"], model.at["tilt.qz"]]] = 0
    prior = (x.copy(), sigma)
    order = sorted({f.pose for f in capture.frames})
    placement_of = {f.pose: f.placement for f in capture.frames}
    alone = {p for p in order if list(placement_of.values()).count(placement_of[p]) == 1}
    held = {p for i, p in enumerate(order) if i % HOLDOUT == HOLDOUT // 2} - alone if hold_out and len(order) >= HOLDOUT else set()
    held_visits = spared_visits(capture, held) if hold_out else set()
    fitted = Capture([f for f in capture.frames if f.pose not in held and f.visit not in held_visits], capture.half, capture.scale, capture.baseline_mm, capture.platform, capture.full_step)
    problem = Problem(model, fitted, prior, capture.pose_sigma())
    poses, visits = problem.zero()
    first_poses(model, fitted, x, poses, prior)
    if previous is not None:
        x[:model.at["target0.rx"]] = previous.x[:model.at["target0.rx"]]
    for free, cameras, move in stages(model):
        x, poses, visits, _ = problem.settle(x, poses, visits, free, cameras, move)
    problem.used = [r <= DROP for r in problem.residuals(x, poses, visits)]
    x, poses, visits, good = problem.finish(x, poses, visits, free)
    cov = problem.covariance(x, poses, visits)
    verdicts = {n: verdict(math.sqrt(cov[model.at[n], model.at[n]]), t) for n, t in TOLERANCE.items()}
    if previous is not None:
        for n, v in verdicts.items():
            if v != "pinned" and previous.sigma(n) > 0:
                prior[0][model.at[n]], prior[1][model.at[n]] = previous.value(n), previous.sigma(n)
        x, poses, visits, good = problem.finish(x, poses, visits, free)
        cov = problem.covariance(x, poses, visits)
    used = np.concatenate([r[u] for r, u in zip(problem.residuals(x, poses, visits), problem.used)])
    holdout = predict_held(model, capture, held, held_visits, x, problem.pose_sigma)
    faults = [] if good else ["solve_diverged"]
    claims = {f.pose: len(f.command) for f in problem.frames}    # roll too when the platform tells it
    slipped = [p for p in poses if capture.platform and np.max(np.abs(poses[p][:claims[p]])) > capture.step() / 2]
    if not capture.platform:
        faults.append("no_platform")
    depths = [np.linalg.norm(x[model.slices[k]][3:]) for k in range(model.placements)]
    if max(depths) < 1.2 * min(depths):
        faults.append("single_depth")
    if all(f.radius == 0 for f in capture.frames):
        faults.append("markers_only")
    if capture.scale == "assumed":
        faults.append("scale_assumed")
    if slipped:
        faults.append("platform_slip")
    sensor, panel = residual_maps(problem, x, poses, visits)
    checks = {"lens_px": leftover(sensor), "panel_mm": leftover(panel), "backlash": backlash(problem, poses, slipped) if capture.platform else (0.0, 0.0),
              "mirror": mirror_errors(problem, x, visits)}
    moves, raw, carry = disagreements(problem, x, poses, visits, cov), cov, np.eye(len(x))
    given = capture.scale in ("baseline", "assumed")
    if given:
        x, carry, s = scaled(model, x, capture.baseline_mm or 200.0)
        cov = carry @ raw @ carry.T
        poses = {p: np.r_[d[:3], d[3:] * s] for p, d in poses.items()}
    names = between(x, model); by = {n: np.zeros(len(x)) for n in names}
    for j in np.flatnonzero(np.diag(cov) > 0):
        h = 1e-3 * math.sqrt(cov[j, j]); up, down = x.copy(), x.copy(); up[j] += h; down[j] -= h
        a, b = between(up, model), between(down, model)
        for n in names:
            by[n][j] = (a[n] - b[n]) / (2 * h)
    derived = {n: (float(v), math.sqrt(max(by[n] @ cov @ by[n], 0))) for n, v in names.items()}
    verdicts.update({n: verdict(d[1], DERIVED_TOLERANCE.get(n, 1)) for n, d in derived.items() if capture.platform or n == "baseline"})
    # Halves that disagree: a quantity is known no better than they agree on it, and
    # no sigma is better than the worst disagreement makes it.
    own = {n: np.eye(len(x))[model.at[n]] if n in model.at else by[n] @ carry for n in verdicts if n != "baseline" or not given}
    apart = {n: d for n, g in own.items() if (d := spread(moves, raw, g))[0]}
    stretch = max([z for _, z, _ in apart.values()], default=0) / CHANCE
    for n in own if apart else ():
        known = max(apart.get(n, (0,))[0], stretch * math.sqrt(own[n] @ raw @ own[n]))
        verdicts[n] = max(verdicts[n], verdict(known, TOLERANCE.get(n, DERIVED_TOLERANCE.get(n, 1))), key=VERDICTS.index)
    checks["apart"] = apart
    faults += [n for n, on in (("halves_disagree", apart), ("lens_shape", checks["lens_px"][0] > 0.01 and checks["lens_px"][1] > 2), ("panel_shape", checks["panel_mm"][0] > 0.02 and checks["panel_mm"][1] > 2),
                               ("platform_backlash", abs(checks["backlash"][0]) > max(0.3e-3, DISAGREE * checks["backlash"][1])),
                               ("mirror_drift", any(abs(m["drift"][0]) > max(2e-4, DISAGREE * m["drift"][1]) for m in checks["mirror"].values())),
                               ("mirror_shape", any(m["rms"] > 2 for m in checks["mirror"].values()))) if on]
    for fault, part in (("lens_shape", "wide."), ("mirror_shape", ".T"), ("mirror_drift", "")):
        if fault in faults:                          # a wrong family of curves has no right coefficients; a drifting gain passes for distance, so for everything
            verdicts.update({n: "weak" for n, v in verdicts.items() if part in n and v == "pinned"})
    return Solution(model, x, cov, poses, visits, verdicts, derived, faults, slipped, [np.flatnonzero(~u) for u in problem.used], holdout, problem, checks,
                    time.perf_counter() - began, float(np.sqrt(np.mean(used**2) / 2)))


def spared_visits(capture, held):
    """One mirror visit of each eye in every placement whose held poses show that eye nothing, each time another one."""
    spared = set()
    for eye in "LR":
        for k in {f.placement for f in capture.frames}:
            frames = [f for f in capture.frames if f.camera == eye and f.placement == k]
            visits = sorted({f.visit for f in frames})
            if len(visits) >= SPARES and not any(f.pose in held for f in frames):
                spared.add(visits[k % len(visits)])
    return spared


def predict_held(model, capture, held, held_visits, x, pose_sigma):
    """Held-out poses and visits: each pose placed by its wide dots alone, then the eyes predicted at
    the commanded volts. rms per axis, mrad (fovea, one offset per visit) and px (wide)."""
    fovea, wide = [], []
    for p in sorted(held | {f.pose for f in capture.frames if f.visit in held_visits}):
        frames = [f for f in capture.frames if f.pose == p]
        if not any(f.camera == "C" for f in frames):
            continue
        problem = Problem(model, Capture([f for f in frames if f.camera == "C"], capture.half), (x, np.zeros(len(x))), pose_sigma)
        poses, visits = problem.zero()
        if not capture.platform:
            poses[p] = hand_held(model, next(f for f in frames if f.camera == "C"), x)
        _, poses, _, _ = problem.fit(x, poses, visits, np.zeros(len(x), bool), cameras="C", tolerance=1e-3)
        for f in (f for f in frames if p in held or f.visit in held_visits):
            e = f.seen - model.project(x, f, poses[p], np.zeros(2), False)
            if f.camera == "C":
                wide.append(np.median(np.abs(e)) / 0.6745)
            else:
                fovea.append(np.median(e, 0) / x[model.at[f"{f.camera}.f"]] * 1e3)
    return {"poses": len(held), "visits": len(held_visits), "fovea_mrad": float(np.sqrt(np.mean(np.square(fovea)))) if fovea else None, "wide_px": float(np.mean(wide)) if wide else None}


# --------------------------------------------------- today's stored records

def record_cubic(p):
    """The records' term order: x3 x2y xy2 y3 x2 xy y2 x y 1."""
    x, y = np.asarray(p, float).T
    return np.stack([x**3, x * x * y, x * y * y, y**3, x * x, x * y, y * y, x, y, np.ones_like(x)], 1)


def record_quadratic(p):
    x, y = np.asarray(p, float).T
    return np.stack([x * x, x * y, y * y, x, y, np.ones_like(x)], 1)


class Aim:
    """Where the solved eye looks: the frame center's hit on the plane at depth z."""

    def __init__(self, model, x, e):
        self.model, self.x, self.e = model, x, e
        p = self.p = dict(zip(EYE, x[model.slices[e]]))
        self.Re, self.P = rotation(np.array([p["rx"], p["ry"], p["rz"]])), np.array([p["x"], p["y"], p["z"]])

    def camera(self, volts):
        """Attitude and center of the virtual camera."""
        p, _, M, n, _, _ = self.model.eye(self.x, self.e, volts, np.zeros(2))
        return self.Re @ M, self.P + self.Re @ (M @ [p["ex"], p["ey"], -p["d"]] + 2 * p["s"] * n)

    def hit(self, volts, z, pixels=None):
        """mm on the plane at depth z seen at each undistorted fovea pixel."""
        R, C = self.camera(volts)
        q = np.zeros((1, 2)) if pixels is None else (np.asarray(pixels, float) - CENTER) / self.p["f"]
        ray = np.column_stack([q, np.ones(len(q))]) @ R.T
        return C[:2] + ray[:, :2] / ray[:, 2:] * (z - C[2])

    def plane_map(self, volts, z):
        """3 x 3: fovea pixel to mm on the plane at depth z."""
        R, C = self.camera(volts); r3 = R[2]
        K = np.array([[1, 0, -CENTER[0]], [0, 1, -CENTER[1]], [0, 0, self.p["f"]]]) / self.p["f"]
        return np.vstack([(z - C[2]) * R[:2] + np.outer(C[:2], r3), r3]) @ K


def kernel_eye(w, z, baseline, e):
    """lib/Motion Geometry::eye: an eye's own angle to wide direction w at depth z."""
    side = 1 if e == "L" else -1
    return np.stack([np.arctan2(z * np.tan(w[:, 0]) + side * baseline / 2, z), w[:, 1]], 1)


def to_records(solution, working_mm=3000.0, volts=150.0, n=25):
    """Today's Camera, Steering and Rig records, right at one depth.

    The kernel only knows two pivots at (-+B/2, 0, 0). Its angle to a point at the
    working depth is paired with the volts whose gaze meets that point, so the
    pivots' height and depth are folded into A2V and V2A there. A2H maps the
    fovea to the fronto-parallel plane at that depth, in units of the wide focal
    length times the magnification, its center on the frame's center.
    `error`: rms and largest, of each fit and, away from the working depth, of the
    pointing (mrad); of A2H, px at the frame's corners, the ignored k_e included."""
    model, x = solution.model, solution.x
    w = dict(zip(WIDE, x[model.slices["wide"]])); baseline = float(between(x, model)["baseline"])
    out = {"camera": {"width": SIZE[0], "height": SIZE[1], "fx": w["f"], "fy": w["f"], "cx": w["cx"], "cy": w["cy"],
                      "distortion": [w["k1"], w["k2"], w["p1"], w["p2"], 0.0]},
           "rig": {"baseline_mm": baseline}, "working_mm": working_mm, "steering": {}, "error": {}}
    side = np.linspace(-volts, volts, n); V = np.stack(np.meshgrid(side, side), -1).reshape(-1, 2)
    corners = np.array([[0, 0], [SIZE[0], 0], [SIZE[0], SIZE[1]], [0, SIZE[1]]], float)
    size = lambda e: {"rms": float(np.sqrt(np.mean(np.sum(e * e, 1)))), "max": float(np.max(np.linalg.norm(e, axis=1)))}
    for e in EYES:
        aim = Aim(model, x, e)
        X = np.array([aim.hit(v, working_mm)[0] for v in V])
        a = kernel_eye(np.arctan(X / working_mm), working_mm, baseline, e)
        scale = record_cubic([[1 / V_UNIT, 1 / V_UNIT]])[0]
        v2a = np.linalg.lstsq(record_cubic(V / V_UNIT), a, rcond=None)[0] * scale[:, None]
        a2v = np.linalg.lstsq(record_cubic(a), V, rcond=None)[0]
        magnification = float(aim.p["f"] * working_mm / (working_mm - aim.camera(np.zeros(2))[1][2]) / w["f"])
        px = w["f"] * magnification / working_mm
        H = []
        for v, mm in zip(V, X):
            h = np.array([[px, 0, CENTER[0] - px * mm[0]], [0, px, CENTER[1] - px * mm[1]], [0, 0, 1]]) @ aim.plane_map(v, working_mm)
            H.append((h / h[2, 2]).ravel())
        stored = record_cubic(V) @ v2a
        a2h = np.linalg.lstsq(record_quadratic(stored), np.array(H), rcond=None)[0]
        out["steering"][e] = {"a2v": a2v.T.tolist(), "v2a": v2a.T.tolist(), "a2h": a2h.T.tolist(), "magnification": magnification, "drift": [0.0, 0.0]}

        def pointing(z):
            """The gaze of the volts the kernel sends to points at depth z, off target, mrad."""
            w_ = np.arctan(X / working_mm)
            sent = record_cubic(kernel_eye(w_, z, baseline, e)) @ a2v
            inside = np.max(np.abs(sent), 1) <= volts
            return (np.array([aim.hit(v, z)[0] for v in sent[inside]]) - np.tan(w_[inside]) * z) / z * 1e3
        fitted, true = record_quadratic(stored) @ a2h, np.array(H)
        view = lambda h: np.einsum("nij,kj->nki", h.reshape(-1, 3, 3), np.column_stack([corners, np.ones(4)]))
        flat = lambda q: q[..., :2] / q[..., 2:]
        bend = (corners - CENTER) * aim.p["k"] * np.sum(((corners - CENTER) / aim.p["f"]) ** 2, 1)[:, None]
        out["error"][e] = {"v2a_mrad": size((stored - a) * 1e3), "a2h_px": size((flat(view(fitted)) - flat(view(true)) + bend).reshape(-1, 2)),
                           "pointing_mrad": {str(int(z)): size(pointing(z)) for z in (1500, 2000, working_mm, 6000, 20000)}}
    return out


# --------------------------------------------------------------- synthetic

def target_layouts():
    spec = importlib.util.spec_from_file_location("target_detect", pathlib.Path(__file__).with_name("target-detect.py"))
    module = sys.modules["target_detect"] = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
    return module.fixture_layouts()


# How far a rig may be from the drawings: what a start has to bridge.
SPREAD = {"wide.f": 30, "wide.cx": 10, "wide.cy": 10, "wide.k1": 0.02, "wide.k2": 0.2, "wide.p1": 5e-4, "wide.p2": 5e-4, **{f"warp{m}": 0.15 for m in range(7)},
          "pan.x": 3e-3, "pan.z": 3e-3, "pan.qx": 5, "pan.qz": 5, "tilt.y": 3e-3, "tilt.z": 3e-3, "tilt.qy": 5, "tilt.qz": 5, **{g: 0.4e-3 for g in GEAR},
          **{f"{e}.{n}": v for e in EYES for n, v in {"rx": 5e-3, "ry": 5e-3, "rz": 5e-3, "x": 4, "y": 4, "z": 4, "f": 250, "k": 0.5, "incidence": 0.02, "fold": 0.01,
                                                       "d": 6, "ex": 1, "ey": 1, "s": 0.5, **{f"T{a}{m}": GAIN * 5e-3 for a in "xy" for m in range(9)}, "Tx0": GAIN * 0.04, "Ty1": GAIN * 0.04}.items()}}
WARP_HALF = tuple(n * 27 * 25.4 / math.hypot(3840, 2160) / 2 for n in (3840, 2160))


@dataclass
class Scene:
    """A synthetic session. `points`: "dots" of the target pattern, or "markers", today's three."""
    distances: tuple = (1500, 3000)
    grid: int = 7
    visits: int = 5
    points: str = "dots"
    wide_dots: int = 1000
    fovea_dots: int = 200
    noise: float = 0.05
    outliers: float = 0.0
    slips: int = 0                 # poses that lost one full step
    angle_error: float = 0.0       # rad, uniform, on top of the platform's 0.3 mrad
    platform: bool = True
    scale: str = "display"
    pitch_error: float = 0.0       # relative, of the pitch the operator stated
    baseline_mm: float | None = None
    # What the model does not know (plan 6.4).
    ripple: float = 0.0            # mm, two waves across the panel's width
    wave: float = 0.0              # px, a lens wave of 720 px
    bloom: float = 0.0             # a wide dot's centroid shifted to one side by this part of its imaged radius
    skew: float = 0.0              # rad, the mirror's axes off 90 degrees
    backlash: float = 0.0          # rad, between rows of opposite tilt direction
    warming: float = 0.0           # relative mirror gain, first pose to last
    steering: float = 0.0          # rad of tilt, a wave of the travel no cubic follows


class Flawed(Model):
    """The rig of a scene, with what the solver's model leaves out."""

    def __init__(self, scene, half):
        super().__init__(len(scene.distances), half)
        self.scene, self.gain = scene, 1.0

    def unmodelled_height(self, points):
        return self.lift + self.scene.ripple * np.sin(2 * math.pi * points[:, 0] / self.half[0] + 0.4) * np.cos(math.pi * points[:, 1] / self.half[1])

    def eye(self, x, e, volts, visit):
        volts = np.asarray(volts, float) * self.gain
        known = np.array([monomials(volts) @ t for t in x[self.slices[e]][-18:].reshape(2, 9)])
        tilt = known + visit + self.scene.steering * np.sin(1.5 * math.pi * volts / V_UNIT + [0.5, 1.0])
        n = turn(np.array([1.0, 0, 0]), -tilt[1]) @ turn(np.array([math.sin(self.scene.skew), math.cos(self.scene.skew), 0]), tilt[0])[:, 2]
        return super().eye(x, e, volts, np.array([math.asin(n[0]), math.atan2(n[1], n[2])]) - known)

    def project(self, x, f, pose, visit, derivatives=True):
        poses = len(self.scene.distances) * self.scene.grid**2
        self.gain = 1 + self.scene.warming * (f.pose / poses - 0.5)
        uv = super().project(x, f, pose, visit, False)
        if f.camera == "C":
            uv = uv + self.scene.wave * np.sin(2 * math.pi * (uv - CENTER) / 720 + 0.7)
            uv = uv + self.scene.bloom * f.radius / x[self.slices[f.placement]][5] * 3200 * np.array([0.8, 0.6])
        return uv


SCENARIOS = {"A: 1.5 m and 3 m": Scene(), "B: 3 m": Scene(distances=(3000,)), "C: today's markers, 3 m": Scene(distances=(3000,), visits=1, points="markers", noise=0.2)}


def synthesize(scene, seed, spread=1.0):
    """(capture, truth): truth has the shared vector, poses, visits and bad dots."""
    rng = np.random.default_rng(seed)
    model = Flawed(scene, WARP_HALF); x, _ = model.start()
    x += np.array([SPREAD.get(n, 0) for n in model.names]) * rng.normal(size=len(x)) * spread
    square = np.array([[-1, -1], [1, -1], [1, 1], [-1, 1]]) / 2
    layouts = target_layouts() if scene.points == "dots" else {}
    grid_step, frames, bad = 4 * FULL_STEP, [], []
    pans, tilts = (np.round(np.linspace(-a, a, scene.grid) / grid_step) * grid_step for a in (0.20, 0.15))
    poses, visits, pose, visit = {}, {}, 0, 0
    for k, z in enumerate(scene.distances):
        x[model.slices[k]] = [*rng.normal(size=3) * 0.02 * spread, *rng.normal(size=2) * 20 * spread, z + rng.normal() * 40 * spread]
        if scene.points == "dots":
            layout = layouts[z]; every = layout.mm(layout.uv); radius = layout.dot * layout.pitchMm / 2
            boards, aims = {c: every for c in "CLR"}, np.array([[0, 0], [-1, -1], [1, 1], [-1, 1], [1, -1]])[:scene.visits] * [215, 121]
            aims = {e: aims for e in EYES}
        else:
            radius = 0.0
            boards = {"L": square * 100 - [100, 0], "R": square * 100 + [100, 0]}; boards["C"] = np.concatenate([boards["L"], square * 50, boards["R"]])
            aims = {"L": np.array([[-100.0, 0]]), "R": np.array([[100.0, 0]])}
        for i, pan in enumerate(pans):
            for tilt in tilts[::1 if i % 2 == 0 else -1]:
                noise = np.random.default_rng([seed, pose])     # its own, so that scenes differ by their flaw alone
                command, delta = np.array([pan, tilt]), noise.normal(size=6) * POSE_SIGMA
                delta[1] += scene.backlash / 2 * (1 if i % 2 == 0 else -1)
                if scene.angle_error:
                    delta[:2] += noise.uniform(-1, 1, 2) * scene.angle_error
                if not scene.platform:
                    command, delta = np.zeros(2), np.array([pan, tilt, *noise.normal(size=4) * [0.02, 30, 30, 60]])
                poses[pose] = delta

                def shoot(c, volts, error, j):
                    f = Frame(c, k, pose, command, boards[c], None, None, volts, j, radius)
                    uv = model.project(x, f, delta, error, False)
                    ok = np.flatnonzero(np.all((uv > 15) & (uv < np.array(SIZE) - 15), 1))
                    most = scene.wide_dots if c == "C" else scene.fovea_dots
                    ok = ok[::max(1, math.ceil(len(ok) / most))]
                    if len(ok) < 4:
                        return False
                    wrong = noise.random(len(ok)) < scene.outliers
                    reach = 0.5 * 2.5 * 2 * radius / z * (3200 if c == "C" else 28800) if radius else 20
                    seen = uv[ok] + noise.normal(size=(len(ok), 2)) * scene.noise + wrong[:, None] * noise.uniform(-reach, reach, (len(ok), 2))
                    frames.append(Frame(c, k, pose, command, boards[c][ok] / (1 + scene.pitch_error), seen, np.full(len(ok), scene.noise), volts, j, radius / (1 + scene.pitch_error)))
                    bad.append(wrong)
                    return True
                if shoot("C", None, None, -1):
                    for e in EYES:
                        for aim in aims[e]:
                            v = np.zeros(2)
                            for _ in range(6):
                                at = lambda v: model.project(x, Frame(e, k, pose, command, aim[None], None, None, v), delta, np.zeros(2), False)[0]
                                here = at(v); J = np.column_stack([at(v + d) - here for d in np.eye(2)])
                                v = v + np.clip(np.linalg.solve(J, CENTER - here), -60, 60)
                            v = np.round(v, 3)
                            if np.max(np.abs(v)) > V_UNIT:
                                continue
                            error = noise.normal(size=2) * VISIT_SIGMA
                            if shoot(e, v, error, visit):
                                visits[visit] = error; visit += 1
                pose += 1
    slipped = sorted(rng.choice(sorted({f.pose for f in frames}), scene.slips, replace=False).tolist())
    for f in frames:                                 # the command says one full step more than the joint did
        if f.pose in slipped:
            f.command = f.command + [FULL_STEP, 0]
    for p in slipped:
        poses[p] = poses[p] - [FULL_STEP, 0, 0, 0, 0, 0]
    return Capture(frames, WARP_HALF, scene.scale, scene.baseline_mm, scene.platform), {"x": x, "poses": poses, "visits": visits, "bad": bad, "slipped": slipped, "model": model}


REPORT = ("wide.f", "wide.cx", "wide.k1", "L.x", "L.y", "L.z", "R.z", "L.rx", "L.ry", "L.rz", "L.Tx0", "L.Ty1", "L.incidence", "L.f", "L.d")


def shown(name, v):
    """In the plan's units: % for gains and f_e, mrad for angles."""
    n = name.split(".")[-1]
    return v / GAIN * 100 if n[0] == "T" else v / 288 if name[0] in "LR" and n == "f" else v * 1e3 if n in ("rx", "ry", "rz", "incidence", "fold", "nonorthogonality") else v


# 1 sigma of the observability study (plan 2.6): scenarios A, B, C.
PLAN_SIGMA = {"wide.f": (0.37, 1.85, 106), "wide.cx": (0.17, 0.52, 36), "wide.k1": (0.0002, 0.0003, 0.012), "L.x": (0.25, 0.36, 14), "L.y": (0.06, 0.26, 14), "L.z": (0.43, 1.8, 100),
              "R.z": (0.43, 1.8, 100), "L.rx": (0.05, 0.11, 4.6), "L.ry": (0.06, 0.12, 8.9), "L.rz": (0.02, 0.03, 0.12), "L.Tx0": (0.08, 0.12, 0.8), "L.Ty1": (0.08, 0.12, 0.8),
              "L.incidence": (0.06, 0.10, 5), "L.f": (0.012, 0.09, None), "L.d": (0.45, 2.8, None)}


def errors(solution, truth):
    return {n: solution.value(n) - truth["x"][solution.model.at[n]] for n in REPORT}


def synth(full):
    size = dict(grid=7) if full else dict(grid=4, wide_dots=150, fovea_dots=25)
    from dataclasses import replace
    for column, (title, scene) in enumerate(SCENARIOS.items()):
        capture, truth = synthesize(replace(scene, **size), 1)
        r = solve(capture)
        print(f"\n{title}: {len(r.poses)} poses, {len(r.visits)} visits, {sum(len(f.points) for f in capture.frames)} dots, {len(r.x)} shared unknowns, {r.seconds:.0f} s, faults {r.faults}, "
              f"rms {r.rms:.3f}, held out {r.holdout}")
        for n, e in errors(r, truth).items():
            plan = PLAN_SIGMA[n][column]
            print(f"  {n:12} error {shown(n, e):10.4f}  sigma {shown(n, r.sigma(n)):9.4f}  plan {plan if plan else '-':>7}  {r.verdicts[n]}")
        truths = between(truth["x"], r.model)
        for n, (v, sigma) in r.derived.items():
            print(f"  {n:24} error {shown(n, v - truths[n]):10.4f}  sigma {shown(n, sigma):9.4f}  {r.verdicts.get(n)}", flush=True)


# ---------------------------------------------------------- the wrong model

FLAWS = {"none": {}, "panel ripple 0.05 mm": {"ripple": 0.05}, "panel ripple 0.2 mm": {"ripple": 0.2}, "lens wave 0.05 px": {"wave": 0.05}, "lens wave 0.2 px": {"wave": 0.2},
         "one-sided bloom 5 %": {"bloom": 0.05}, "mirror axes off by 20 mrad": {"skew": 0.02}, "row backlash 0.6 mrad": {"backlash": 0.6e-3}, "row backlash 1.2 mrad": {"backlash": 1.2e-3},
         "mirror gain drifts 0.03 %": {"warming": 3e-4}, "mirror gain drifts 0.3 %": {"warming": 3e-3}, "mirror gain drifts 1 %": {"warming": 1e-2},
         "steering wave 0.05 mrad": {"steering": 0.025e-3}, "steering wave 0.4 mrad": {"steering": 0.2e-3}}


def end_to_end(solution, truth):
    """rms, mrad: where the wide image says a fovea looks against where it does, at 1.5, 3
    and 6 m, over the travel. What the runtime sees of every error together."""
    side = np.linspace(-120, 120, 9); V = np.stack(np.meshgrid(side, side), -1).reshape(-1, 2); out = []
    truth["model"].gain = 1.0                        # the middle of the capture

    def pixel(model, x, e, z):
        (F, cx, cy, k1, k2, p1, p2), aim = x[:7], Aim(model, x, e)
        u, v = np.array([aim.hit(a, z)[0] for a in V]).T / z; r = u * u + v * v; g = 1 + k1 * r + k2 * r * r
        uv = np.stack([F * (u * g + 2 * p1 * u * v + p2 * (r + 2 * u * u)) + cx, F * (v * g + p1 * (r + 2 * v * v) + 2 * p2 * u * v) + cy], 1)
        return uv + getattr(model, "scene", Scene()).wave * np.sin(2 * math.pi * (uv - CENTER) / 720 + 0.7)
    for z in (1500, 3000, 6000):
        d = np.concatenate([pixel(solution.model, solution.x, e, z) - pixel(truth["model"], truth["x"], e, z) for e in EYES])
        out.append(float(np.sqrt(np.mean(np.sum(d * d, 1)))) / 3200 * 1e3)
    return out


def wrong(file=None):
    """Each flaw alone, on the same noise: what it moves, and what says so."""
    rows = []
    for setup, distances in (("1.5 + 3 m", (1500, 3000)), ("3 m only", (3000,))):
        clean = None
        for name, flaw in FLAWS.items():
            capture, truth = synthesize(Scene(distances=distances, wide_dots=250, fovea_dots=60, **flaw), 1)
            r = solve(capture); truths = between(truth["x"], r.model)
            off = {**{n: r.value(n) - truth["x"][r.model.at[n]] for n in TOLERANCE}, **{n: v - truths[n] for n, (v, _) in r.derived.items()}}
            clean = clean or off
            sigma = lambda n: r.sigma(n) if n in TOLERANCE else r.derived[n][1]
            bias = sorted(((abs(off[n] - clean[n]) / TOLERANCE.get(n, DERIVED_TOLERANCE.get(n, 1)), n, abs(off[n] - clean[n]) / sigma(n)) for n in r.verdicts), reverse=True)
            still = [b for b in bias if r.verdicts[b[1]] == "pinned" and b[0] > 1]
            rows.append({"setup": setup, "flaw": name, "mrad": end_to_end(r, truth), "worst": bias[0], "pinned": still[0] if still else None, "count": list(r.verdicts.values()).count("pinned"),
                         "holdout": r.holdout, "faults": r.faults, "checks": r.checks})
            q = rows[-1]
            print(f"{setup:10} {name:27} mrad {' '.join(f'{m:.3f}' for m in q['mrad'])}  held {r.holdout['fovea_mrad']:.3f} mrad {r.holdout['wide_px']:.3f} px  worst {q['worst'][1]} {q['worst'][0]:.1f} tol  "
                  f"pinned but off by more than its tolerance: {q['pinned'] and (q['pinned'][1], round(q['pinned'][0], 2))}  {q['count']} pinned  {', '.join(r.faults)}", flush=True)
    if file:
        pathlib.Path(file).write_text(json.dumps(rows, default=float))


# ------------------------------------------------------------------ vectors

def compact(capture):
    """A capture as JSON: the port reads exactly these numbers."""
    return {"half": list(capture.half), "scale": capture.scale, "baselineMm": capture.baseline_mm, "platform": capture.platform,
            "frames": [{"camera": f.camera, "placement": f.placement, "pose": f.pose, "visit": f.visit, "command": [float(c) for c in f.command],
                        "volts": None if f.volts is None else f.volts.tolist(), "radius": round(f.radius, 6), "sigma": float(f.sigma[0]),
                        "dots": np.round(np.column_stack([f.points, f.seen]), 4).tolist()} for f in capture.frames]}


def expanded(doc):
    """The reverse of `compact`."""
    frames = []
    for f in doc["frames"]:
        d = np.array(f["dots"])
        frames.append(Frame(f["camera"], f["placement"], f["pose"], np.array(f["command"]), d[:, :2], d[:, 2:], np.full(len(d), f["sigma"]),
                            None if f["volts"] is None else np.array(f["volts"]), f["visit"], f["radius"]))
    return Capture(frames, tuple(doc["half"]), doc["scale"], doc["baselineMm"], doc["platform"])


def recorded(file, wide_dots=1000):
    """A run's evidence as the capture its solver was given, but for the poses after the platform's datum
    changed, which this solver leaves out: docs/spec/application/calibrate-rig.md#evidence."""
    frames, run, target = {}, None, None
    with gzip.open(file, "rt") as lines:
        for line in map(json.loads, lines):
            if line["kind"] == "run":
                run = line
            elif line["kind"] == "target":
                target = line
            elif line["kind"] == "pose" and (not line["used"] or line.get("byHand")):
                frames.pop(line["pose"], None)
            elif line["kind"] == "picture" and line["role"] in ("wide", "visit"):
                results = line["results"]
                ids = np.array(sorted(set.intersection(*(set(r["ids"]) for r in results))))
                if line["camera"] == "C":
                    every = math.ceil(math.sqrt(len(ids) / wide_dots))
                    ids = ids[(ids % target["columns"] % every == 0) & (ids // target["columns"] % every == 0)]
                seen = np.mean([np.array(r["xy"]).reshape(-1, 2)[np.searchsorted(r["ids"], ids)] for r in results], 0)
                spec, cell, n = target["spec"], target["cell"], np.array([target["columns"], target["rows"]])
                size = np.array([spec["width"], spec["height"]])
                points = (np.floor((size - (n - 1) * cell) / 2 + 0.5) + np.column_stack([ids % n[0], ids // n[0]]) * cell - size / 2) * spec["pitchMm"]
                sigma = np.median([np.median(r["sigma"]) for r in results]) / math.sqrt(len(results))
                frames.setdefault(line["pose"], []).append(Frame(line["camera"], line["placement"], line["pose"], np.array(line["command"]), points, seen, np.full(len(ids), sigma),
                                                                 None if line["volts"] is None else np.array(line["volts"]), line["visit"], target["dot"] * spec["pitchMm"] / 2))
    return Capture([f for pose in frames.values() if len(pose) > 1 for f in pose], tuple(size * spec["pitchMm"] / 2), spec["scale"], run["baselineMm"], run["platform"], run.get("fullStep"))


def rerun(file):
    capture = recorded(file); r = solve(capture)
    print(f"{len({f.pose for f in capture.frames})} poses, {len(r.visits)} visits, {r.seconds:.0f} s, faults {r.faults}, rms {r.rms:.3f}, held out {r.holdout}")
    for n, v in r.verdicts.items():
        value, sigma = (r.value(n), r.sigma(n)) if n in TOLERANCE else r.derived[n]
        print(f"  {n:24} {value:14.6f}  sigma {sigma:10.6f}  {v}")


SMALL = dict(grid=3, visits=3, wide_dots=30, fovea_dots=8)
GOLDEN = {"two placements": Scene(**SMALL), "wrong dots and a lost step": Scene(**SMALL, outliers=0.1, slips=2),
          "one placement": Scene(**{**SMALL, "distances": (3000,), "grid": 4}),
          "markers": Scene(distances=(3000,), grid=4, visits=1, points="markers", noise=0.2),
          "no platform, scaled by the baseline": Scene(**SMALL, platform=False, scale="baseline", baseline_mm=205.0, pitch_error=0.02),
          "a lens, a mirror and a platform the model does not know": Scene(grid=4, visits=3, wide_dots=60, fovea_dots=8, scale="baseline", baseline_mm=200.0, wave=0.2, warming=0.01, backlash=1.2e-3)}


def vectors():
    cases = []
    for seed, (name, scene) in enumerate(GOLDEN.items()):
        doc = compact(synthesize(scene, seed)[0]); capture = expanded(doc)
        r = solve(capture)
        one = next(f for f in capture.frames if f.camera == "R"); pose, visit = np.arange(1, 7) * 1e-3, np.array([1e-3, -2e-3])
        uv, J, Jp, Jv = r.model.project(r.x, one, pose, visit)
        cases.append({"name": name, "capture": doc, "oracle": {
            "names": r.model.names, "x": r.x.tolist(), "sigma": np.sqrt(np.clip(np.diag(r.cov), 0, None)).tolist(),
            "poses": {str(p): v.tolist() for p, v in r.poses.items()}, "visits": {str(p): v.tolist() for p, v in r.visits.items()},
            "verdicts": r.verdicts, "derived": {n: list(v) for n, v in r.derived.items()}, "faults": r.faults, "slipped": [int(p) for p in r.slipped],
            "dropped": [d.tolist() for d in r.dropped], "holdout": r.holdout, "checks": r.checks, "records": to_records(r) if name == "two placements" else None,
            "frame": {"index": next(i for i, f in enumerate(capture.frames) if f is one), "pose": pose.tolist(), "visit": visit.tolist(),
                      "pixels": uv[:2].tolist(), "columns": r.model.columns(one).tolist(), "shared": J[:2].tolist(), "byPose": Jp[:2].tolist(), "byVisit": Jv[:2].tolist()}}})
    return cases


def golden(file):
    cases = vectors()
    with open(file, "w") as out:
        out.write(json.dumps({"generator": "python3 scripts/rig-solve.py golden app/test/fixtures/rig-solve.json", "cases": cases}, separators=(",", ":")) + "\n")
    print(f"{file}: {len(cases)} cases, " + ", ".join(str(sum(len(f["dots"]) for f in c["capture"]["frames"])) for c in cases) + " dots")


def main():
    a = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    a.add_argument("command", choices=("synth", "wrong", "run", "golden")); a.add_argument("file", nargs="?"); a.add_argument("--full", action="store_true")
    o = a.parse_args()
    if o.command == "synth":
        synth(o.full)
    elif o.command == "wrong":
        wrong(o.file)
    elif not o.file:
        a.error(f"{o.command} needs a file")
    else:
        (rerun if o.command == "run" else golden)(o.file)


if __name__ == "__main__":
    main()
