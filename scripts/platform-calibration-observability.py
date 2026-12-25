#!/usr/bin/env python3
# ------------------------------------------------------
# Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
# This source code is licensed under the MIT license.
# You may find the full license in project root directory.
# -------------------------------------------------------
"""What a pan-tilt platform in front of a flat dot display can calibrate.

Lengths in mm, angles in rad, x right, y down, z forward.

World: the pan axis is y through the origin; the tilt axis passes at `axis.a`
in front of it, `axis.nonorth` off square. The rig frame equals the world at
pan = tilt = 0, so the pan zero is the display's yaw and no gauge is left.
Wide camera: pinhole + k1 k2 p1 p2 at `wide.t` from the rotation center.
Fovea: a camera behind a mirror that tilts about a pivot P (`eye.t`). Reflected,
it is a virtual camera at P + V(t) (ex, ey, -d) + 2 s n(t): it stays `d` behind
the pivot along the gaze, V its rotation, n the mirror normal, s the distance of
the reflecting surface from the pivot. The mirror's tilts are cubic in the volts.

The platform reading is a prior on each pose: pan and tilt error, plus a small
wobble in the other four degrees of freedom. Its repeatable error is a sine and a
cosine per axis and period (GEAR). Every mirror visit has its own error per axis,
the display a smooth warp. All are nuisances with a zero-mean prior.
Precision is the inverse of the information matrix at the true geometry.

  platform-calibration-observability.py tables        the numbers
  platform-calibration-observability.py figures DIR   the figures
"""
import argparse
import math
import sys
from dataclasses import dataclass, replace

import numpy as np

EYES = ("L", "R")
WIDE_F, FOVEA_F = 3200.0, 28800.0        # px (store: 3199/3165, magnification 9.1-9.3)
SIZE = (1440, 1080)
V_RANGE = 155.0                          # V used of the 170 V the records reach
INCIDENCE = math.radians(31)             # from the image roll in the stored records, tan i = 0.6
SIZE_CENTER = np.array(SIZE) / 2
DISPLAY = (597.0, 336.0)                 # 27 inch, 16:9
WARP = 7
# Repeatable platform error of a 1.8 degree stepper on a 6:1 toothed belt, by its
# period in degrees of the joint: joint pulley runout and gravity, motor pulley
# runout, belt tooth (2 mm on 120 teeth), the 4 full steps of an electrical cycle.
GEAR = {"360": "runout", "60": "runout", "3": "mesh", "1.2": "electrical"}
FULL_STEP = math.radians(0.3)
SAME_PHASE = 4 * FULL_STEP


# ------------------------------------------------------------------ model

def rot(axis, a):
    a = np.asarray(a, float)
    c, s, o, i = np.cos(a), np.sin(a), np.zeros_like(a), np.ones_like(a)
    rows = {"x": (i, o, o, o, c, -s, o, s, c), "y": (c, o, s, o, i, o, -s, o, c), "z": (c, -s, o, s, c, o, o, o, i)}[axis]
    return np.stack(rows, -1).reshape(a.shape + (3, 3))


def euler(r):
    return rot("z", r[2]) @ rot("y", r[1]) @ rot("x", r[0])


def mul(M, v):
    return np.einsum("...ij,...j->...i", M, v)


def tmul(M, v):
    return np.einsum("...ji,...j->...i", M, v)


def monomials(v):
    x, y = v[..., 0], v[..., 1]
    return np.stack([x, y, x * x, x * y, y * y, x**3, x * x * y, x * y * y, y**3], -1)


def warp_modes(p):
    x, y = p[..., 0] / (DISPLAY[0] / 2), p[..., 1] / (DISPLAY[1] / 2)
    return np.stack([x * x, x * y, y * y, x**3, x * x * y, x * y * y, y**3], -1)


class Params:
    """Names, true values and tolerance (what counts as a pinned value)."""

    def __init__(self, displays):
        self.names, self.x, self.tol, self.prior = [], [], [], []
        add = self.add
        add("axis.a", 5, 1, "lever"); add("axis.nonorth", 2e-3, 2e-4)
        for axis in ("pan", "tilt"):
            for period, source in GEAR.items():
                for f in "sc":
                    add(f"gear.{axis}.{period}{f}", 0, 3e-4, source)
        add("scale", 0, 1e-3, 1e-9)
        for k, (z, tilt) in enumerate(displays):
            for n, v, t in zip("xyz", (0, 0, z), (1, 1, 1)):
                add(f"disp{k}.t{n}", v, t, "lever" if n == "z" else None)
            for n, v in zip("xyz", (0, tilt, 0)):
                add(f"disp{k}.r{n}", v, 2e-4)
        for m in range(WARP):
            add(f"warp{m}", 0, 0.1, "flat")
        for n, v, t in (("fx", WIDE_F, 1.6), ("fy", WIDE_F, 1.6), ("cx", 720, 1), ("cy", 540, 1),
                        ("k1", -0.1, 5e-3), ("k2", 0.3, 0.1), ("p1", 0, 5e-4), ("p2", 0, 5e-4)):
            add("wide." + n, v, t)
        for n, v in zip("xyz", (0, 20, 40)):
            add("wide.t" + n, v, 1, "lever")
        for n in "xyz":
            add("wide.r" + n, 0, 2e-4)
        for e in EYES:
            side = -1 if e == "L" else 1
            for n, v in zip("xyz", (100 * side, 20, 60)):
                add(f"{e}.t{n}", v, 1)
            for n in "xyz":
                add(f"{e}.r{n}", 0, 2e-4)
            add(f"{e}.f", FOVEA_F, 14.4); add(f"{e}.k1", 0, 0.05)
            add(f"{e}.d", self.D_TRUE, 1)
            add(f"{e}.ex", 0, 1, "decentre"); add(f"{e}.ey", 0, 1, "decentre")
            add(f"{e}.s", 0, 0.5, "surface")
            add(f"{e}.incidence", INCIDENCE, 2e-3)
            add(f"{e}.fold", 0 if e == "L" else math.pi, 2e-3)
            gain = V_RANGE * 1e-3 / 2
            lin = {("x", 0): gain, ("y", 1): gain / math.cos(INCIDENCE) * 0.87}
            for axis in "xy":
                for m in range(9):
                    add(f"{e}.g{axis}{m}", lin.get((axis, m), 0), gain * 1e-3)
        self.x, self.tol = np.array(self.x, float), np.array(self.tol, float)
        self.at = {n: i for i, n in enumerate(self.names)}

    D_TRUE = 40.0

    def add(self, name, value, tol, prior=None):
        self.names.append(name); self.x.append(value); self.tol.append(tol); self.prior.append(prior)


def tilt_normal(get, e, volts, error):
    """The mirror normal in the eye's frame; `error` is of the gaze, rad per axis."""
    m = monomials(volts / V_RANGE)
    ty = m @ np.array([get(f"{e}.gx{k}") for k in range(9)]) + error[..., 0] / 2
    tx = m @ np.array([get(f"{e}.gy{k}") for k in range(9)]) + error[..., 1] / (2 * math.cos(INCIDENCE))
    base = rot("z", get(f"{e}.fold")) @ rot("y", get(f"{e}.incidence"))
    sign = 1 if e == "L" else -1       # the fold is turned by pi for R: keep volts right and down
    local = np.stack([np.sin(sign * ty), -np.sin(-sign * tx) * np.cos(ty), np.cos(ty) * np.cos(tx)], -1)
    return mul(base, local), base[:, 2]


def reflect(n):
    return np.eye(3) - 2 * n[..., :, None] * n[..., None, :]


def virtual_camera(get, e, volts, error):
    n, n0 = tilt_normal(get, e, volts, error)
    V = reflect(n) @ reflect(n0)
    center = mul(V, np.array([get(f"{e}.ex"), get(f"{e}.ey"), -get(f"{e}.d")])) + 2 * get(f"{e}.s") * n
    R = euler([get(f"{e}.r{k}") for k in "xyz"])
    return R @ V, np.array([get(f"{e}.t{k}") for k in "xyz"]) + mul(R, center)


def gear(get, axis, angle):
    out = 0
    for period in GEAR:
        w = 2 * math.pi / math.radians(float(period))
        out = out + get(f"gear.{axis}.{period}s") * np.sin(w * angle) + get(f"gear.{axis}.{period}c") * (np.cos(w * angle) - 1)
    return out


def to_rig(get, X, platform, error):
    pan = platform[..., 0] + error[..., 0] + gear(get, "pan", platform[..., 0])
    tilt = platform[..., 1] + error[..., 1] + gear(get, "tilt", platform[..., 1])
    a = np.array([0, 0, get("axis.a")])
    square = rot("z", get("axis.nonorth"))
    Rt = square @ rot("x", tilt) @ square.T
    rig = tmul(Rt, tmul(rot("y", pan), X) - a) + a
    if error.shape[-1] == 2:
        return rig
    roll = error[..., 2:3] * np.stack([rig[..., 1], -rig[..., 0], np.zeros(len(rig))], -1)
    return rig + roll - error[..., 3:]


def display_points(get, k, dots, offset=0.0):
    p = np.concatenate([dots * (1 + get("scale")), (warp_modes(dots) @ np.array([get(f"warp{m}") for m in range(WARP)]))[..., None]], -1)
    return mul(euler([get(f"disp{k}.r{n}") for n in "xyz"]), p + offset) + np.array([get(f"disp{k}.t{n}") for n in "xyz"])


@dataclass
class Frames:
    """Observations of one camera at one display position, one row per dot."""
    camera: str
    display: int
    dots: np.ndarray
    platform: np.ndarray
    volts: np.ndarray
    pose: np.ndarray         # platform pose index
    visit: np.ndarray        # mirror visit index, -1 for the wide camera


def lens(get, u):
    """Wide camera: the pixel of a normalized direction."""
    r2 = np.sum(u * u, 1); radial = 1 + get("wide.k1") * r2 + get("wide.k2") * r2 * r2
    xy = u[:, 0] * u[:, 1]
    dx = u[:, 0] * radial + 2 * get("wide.p1") * xy + get("wide.p2") * (r2 + 2 * u[:, 0] ** 2)
    dy = u[:, 1] * radial + get("wide.p1") * (r2 + 2 * u[:, 1] ** 2) + 2 * get("wide.p2") * xy
    return np.stack([get("wide.fx") * dx + get("wide.cx"), get("wide.fy") * dy + get("wide.cy")], -1)


def project(P, x, f, perr=None, merr=None, offset=0.0):
    get = lambda name: x[P.at[name]]
    zero = np.zeros((len(f.dots), 2))
    X = to_rig(get, display_points(get, f.display, f.dots, offset), f.platform, zero if perr is None else perr)
    if f.camera == "C":
        q = tmul(euler([get(f"wide.r{n}") for n in "xyz"]), X - np.array([get(f"wide.t{n}") for n in "xyz"]))
        return lens(get, q[:, :2] / q[:, 2:])
    e = f.camera
    R, C = virtual_camera(get, e, f.volts, zero if merr is None else merr)
    q = tmul(R, X - C)
    u = q[:, :2] / q[:, 2:]
    return get(f"{e}.f") * u * (1 + get(f"{e}.k1") * np.sum(u * u, 1))[:, None] + np.array([SIZE[0] / 2, SIZE[1] / 2])


# --------------------------------------------------------------- sequence

@dataclass
class Plan:
    displays: tuple = ((3000.0, 0.0),)     # (distance, yaw of the display)
    grid: tuple = (7, 7)
    extent: tuple = (0.20, 0.15)           # platform half range
    visits: int = 5                        # mirror visits per platform pose
    pitch: float = 15.0
    layout: str = "dots"                   # "markers": today's three, one visit; "point": one dot, wide only
    snap: float = 0.0                      # platform angles are multiples of this


def layout(plan):
    if plan.layout == "point":
        return {"C": np.zeros((1, 2))}
    if plan.layout == "markers":
        square = np.array([[-1, -1], [1, -1], [1, 1], [-1, 1]]) / 2
        return {"L": square * 100 + [-100, 0], "R": square * 100 + [100, 0], "C": np.concatenate([square * 100 + [-100, 0], square * 50, square * 100 + [100, 0]])}
    x = np.arange(-(DISPLAY[0] // 2 // plan.pitch), DISPLAY[0] // 2 // plan.pitch + 1) * plan.pitch
    y = np.arange(-(DISPLAY[1] // 2 // plan.pitch), DISPLAY[1] // 2 // plan.pitch + 1) * plan.pitch
    all_dots = np.stack(np.meshgrid(x, y), -1).reshape(-1, 2)
    return {"L": all_dots, "R": all_dots, "C": all_dots[::2]}


def inside(uv, border=12):
    return np.all((uv > border) & (uv < np.array(SIZE) - border), 1)


def aim(P, x, e, target, platform, k):
    """Volts that put the display point at the frame center."""
    f = Frames(e, k, target[None], platform[None], np.zeros((1, 2)), None, None)
    v = np.zeros(2)
    for _ in range(6):
        J = np.zeros((2, 2)); u0 = project(P, x, replace(f, volts=v[None]))[0]
        for i in range(2):
            dv = v.copy(); dv[i] += 1
            J[:, i] = project(P, x, replace(f, volts=dv[None]))[0] - u0
        v = v + np.clip(np.linalg.solve(J, np.array(SIZE) / 2 - u0), -60, 60)
    return v


def sequence(P, plan):
    x, dots, frames, pose, visit = P.x, layout(plan), [], 0, 0
    if plan.layout == "markers":
        aims = {"L": np.array([[-100.0, 0]]), "R": np.array([[100.0, 0]])}
    else:
        c = np.array([[0, 0], [-1, -1], [1, 1], [-1, 1], [1, -1], [0, 1], [0, -1], [1, 0], [-1, 0]])[:plan.visits]
        aims = {e: c * np.array(DISPLAY) * 0.36 for e in EYES}
    for k in range(len(plan.displays)):
        rows = {c: [] for c in "CLR"}
        cameras = [c for c in "CLR" if c in dots]
        for pan in np.linspace(-1, 1, plan.grid[0]) * plan.extent[0]:
            for tilt in np.linspace(-1, 1, plan.grid[1]) * plan.extent[1]:
                # scattered, so no pose repeats a phase of the 1.2 degree gear period
                here = np.array([pan, tilt]) + 1e-3 * np.array([(pose * 7) % 11, (pose * 5) % 13])
                if plan.snap:
                    here = np.round(np.array([pan, tilt]) / plan.snap) * plan.snap
                for c in cameras:
                    for target in ([None] if c == "C" else aims[c]):
                        v = np.zeros(2) if c == "C" else aim(P, x, c, target, here, k)
                        if np.any(np.abs(v) > V_RANGE):
                            continue
                        n = len(dots[c])
                        f = Frames(c, k, dots[c], np.tile(here, (n, 1)), np.tile(v, (n, 1)), np.full(n, pose), np.full(n, -1 if c == "C" else visit))
                        ok = inside(project(P, x, f))
                        if ok.sum() < min(4, n):
                            continue
                        rows[c].append((f.dots[ok], f.platform[ok], f.volts[ok], f.pose[ok], f.visit[ok]))
                        visit += c != "C"
                pose += 1
        for c, r in rows.items():
            if r:
                frames.append(Frames(c, k, *(np.concatenate(a) for a in zip(*r))))
    return frames, pose, visit


# ------------------------------------------------------------ information

@dataclass
class Noise:
    dot: float = 0.05              # px
    marker: float | None = None    # px of the fovea cameras when it differs
    platform: float = 0.3e-3       # rad per axis and pose
    mirror: float = 0.3e-3         # rad of gaze per axis and visit
    flat: float = 0.1              # mm per warp mode
    runout: float = 1.3e-3         # rad, 0.05 mm on the 38 mm joint pulley
    mesh: float = 0.3e-3           # rad
    electrical: float = 0.3e-3     # rad
    wobble: float = 0.05e-3        # rad of roll per pose
    play: float = 0.05             # mm per axis and pose
    lever: float = math.inf        # mm, a measured geometry
    decentre: float = 1.0          # mm
    surface: float = 0.5           # mm


class Study:
    """The Jacobian of one plan; precision for any noise without rebuilding it."""

    def __init__(self, plan, d=40.0, metric=True, keep=False):
        Params.D_TRUE = d
        self.P, self.plan, self.metric = Params(plan.displays), plan, metric
        self.frames, self.poses, self.visits = sequence(self.P, plan)
        S, n = len(self.P.names), len(self.P.names) + 6 * self.poses + 2 * self.visits
        self.S, self.info, self.count, self.jacobians = S, {"fovea": np.zeros((n, n))}, 0, []
        for f in self.frames:
            m = len(f.dots); self.count += m
            J = np.empty((2 * m, S))
            for i in range(S):
                name, h = self.P.names[i], self.P.tol[i] * 0.5
                if (name[0] in "LR" and name[0] != f.camera) or (name.startswith("wide") and f.camera != "C") or (name.startswith("disp") and name[4] != str(f.display)):
                    J[:, i] = 0; continue
                a, b = self.P.x.copy(), self.P.x.copy(); a[i] += h; b[i] -= h
                J[:, i] = ((project(self.P, a, f) - project(self.P, b, f)) / (2 * h)).ravel()
            N = self.info.setdefault("fovea" if f.camera in EYES else "wide", np.zeros((n, n)))
            N[:S, :S] += J.T @ J
            blocks = [(S + 6 * f.pose, "perr", 6)] + ([(S + 6 * self.poses + 2 * f.visit, "merr", 2)] if f.camera in EYES else [])
            K, Jm = [], J.reshape(m, 2, S)
            for start, kind, width in blocks:
                D = np.empty((m, 2, width))
                for i in range(width):
                    h = 1e-5 if i < 3 else 0.1
                    e = np.zeros((m, width)); e[:, i] = h
                    D[:, :, i] = (project(self.P, self.P.x, f, **{kind: e}) - project(self.P, self.P.x, f, **{kind: -e})) / (2 * h)
                K.append((start, D))
            if keep:
                self.jacobians.append((f, Jm, K))
            for start, D in K:
                cross = np.einsum("mki,mks->mis", D, Jm)
                for i in range(D.shape[2]):
                    block = np.zeros((n, S)); np.add.at(block, start + i, cross[:, i])
                    N[:, :S] += block; N[:S, :] += block.T
                for start2, D2 in K:
                    dd = np.einsum("mki,mkj->mij", D, D2)
                    for i in range(D.shape[2]):
                        for j in range(D2.shape[2]):
                            np.add.at(N, (start + i, start2 + j), dd[:, i, j])

    def prior(self, noise, free=()):
        """1 / sigma^2 per unknown, split by the source it belongs to."""
        n = len(self.info["wide"]); out = {k: np.zeros(n) for k in ("weak", "platform", "gear", "wobble", "mirror", "flat", "mechanics")}
        source = {"runout": "gear", "mesh": "gear", "electrical": "gear", "lever": "mechanics", "flat": "flat", "decentre": "mechanics", "surface": "mechanics"}
        for i, (p, tol) in enumerate(zip(self.P.prior, self.P.tol)):
            if self.P.names[i] == "scale":
                out["weak"][i] = 1 / (1e-7 if self.metric else 1.0) ** 2
            elif p in source and p not in free and math.isfinite(getattr(noise, p)):
                out[source[p]][i] = 1 / max(getattr(noise, p), 1e-9) ** 2
            else:
                out["weak"][i] = 1 / (1e5 * tol) ** 2
        S = self.S
        per_pose = slice(S, S + 6 * self.poses)
        out["platform"][per_pose] = np.tile([1 / max(noise.platform, 1e-9) ** 2] * 2 + [0] * 4, self.poses)
        out["wobble"][per_pose] = np.tile([0, 0, 1 / noise.wobble**2] + [1 / noise.play**2] * 3, self.poses)
        out["mirror"][S + 6 * self.poses:] = 1 / max(noise.mirror, 1e-9) ** 2
        return out

    def data(self, noise):
        return self.info["wide"] / noise.dot**2 + self.info["fovea"] / (noise.marker or noise.dot) ** 2

    def covariance(self, noise, free=()):
        """The structural covariance and each source's share of it."""
        data, priors = self.data(noise), self.prior(noise, free)
        N = data + np.diag(sum(priors.values()))
        w = 1 / np.sqrt(np.diag(N))
        G = np.linalg.inv(N * w[:, None] * w) * w[:, None] * w
        S = self.S
        share = {"dots": G[:S] @ data @ G[:, :S]}
        for k, p in priors.items():
            share[k] = (G[:S] * p) @ G[:, :S]
        return G[:S, :S], share

    def bias(self, noise, error):
        """What an unmodelled pixel error does to the structural unknowns, and the
        rms it leaves in the residuals. Needs keep=True."""
        N = self.data(noise) + np.diag(sum(self.prior(noise).values()))
        g, seen = np.zeros(len(N)), [error(f) for f, _, _ in self.jacobians]
        for e, (f, J, K) in zip(seen, self.jacobians):
            e = e / (noise.dot if f.camera == "C" else noise.marker or noise.dot) ** 2
            g[:self.S] += np.einsum("mks,mk->s", J, e)
            for start, D in K:
                for i in range(D.shape[2]):
                    np.add.at(g, start + i, np.einsum("mk,mk->m", D[:, :, i], e))
        w = 1 / np.sqrt(np.diag(N)); step = w * np.linalg.solve(N * w[:, None] * w, w * g)
        left = []
        for e, (f, J, K) in zip(seen, self.jacobians):
            fit = J @ step[:self.S]
            for start, D in K:
                fit = fit + np.einsum("mki,mi->mk", D, step[start[:, None] + np.arange(D.shape[2])])
            left.append((e - fit).ravel())
        return step[:self.S], float(np.sqrt(np.mean(np.concatenate(left) ** 2)))

    def sigma(self, noise, free=()):
        C, share = self.covariance(noise, free)
        s = np.sqrt(np.clip(np.diag(C), 0, None))
        return dict(zip(self.P.names, s)), {k: dict(zip(self.P.names, np.sqrt(np.clip(np.diag(v), 0, None)))) for k, v in share.items()}

    def spectrum(self, noise, free=()):
        """Singular values of the structural information in units of the tolerances,
        with each unknown's nuisances solved out. Below 1: looser than the tolerance."""
        keep = [i for i, n in enumerate(self.P.names) if not n.startswith(("warp", "gear")) and (n != "scale" or not self.metric)]
        C, _ = self.covariance(noise, free)
        t = self.P.tol[keep]
        w, U = np.linalg.eigh(C[np.ix_(keep, keep)] / t[:, None] / t)
        return 1 / np.sqrt(np.clip(w[::-1], 1e-30, None)), U[:, ::-1], [self.P.names[i] for i in keep]


# --------------------------------------------- the classic planar calibration

def zhang_sigma(dot, poses=20, corners=(9, 6), flat=0.1, seed=0):
    """sigma of the wide intrinsics from free poses of a flat board filling the view."""
    rng = np.random.default_rng(seed)
    x, y = np.linspace(-DISPLAY[0] / 2, DISPLAY[0] / 2, corners[0]), np.linspace(-DISPLAY[1] / 2, DISPLAY[1] / 2, corners[1])
    dots = np.stack(np.meshgrid(x, y), -1).reshape(-1, 2)
    P = Params(((3000.0, 0.0),)); names = [n for n in P.names if n.startswith("wide.") and n[5] in "fckp"]
    unknown = names + [f"warp{m}" for m in range(WARP)]
    k = len(unknown); N = np.zeros((k + 6 * poses,) * 2); steps = [P.tol[P.at[n]] * 0.5 for n in unknown]
    for p in range(poses):
        while True:
            z = rng.uniform(1300, 2600)
            pose = np.r_[rng.uniform(-0.12, 0.12) * z, rng.uniform(-0.08, 0.08) * z, z, rng.uniform(-0.7, 0.7, 2), rng.uniform(-0.3, 0.3)]

            def view(x, pose):
                x = x.copy()
                for n, v in zip(("tx", "ty", "tz", "rx", "ry", "rz"), pose):
                    x[P.at["disp0." + n]] = v
                f = Frames("C", 0, dots, np.zeros((len(dots), 2)), None, None, None)
                return project(P, x, f)
            ok = inside(view(P.x, pose))
            if ok.sum() > 0.7 * len(dots):
                break
        J = np.zeros((2 * ok.sum(), len(N)))
        for i, (n, h) in enumerate(zip(unknown, steps)):
            a, b = P.x.copy(), P.x.copy(); a[P.at[n]] += h; b[P.at[n]] -= h
            J[:, i] = ((view(a, pose) - view(b, pose))[ok] / (2 * h)).ravel()
        for i in range(6):
            h = 0.5 if i < 3 else 1e-4
            a, b = pose.copy(), pose.copy(); a[i] += h; b[i] -= h
            J[:, k + 6 * p + i] = ((view(P.x, a) - view(P.x, b))[ok] / (2 * h)).ravel()
        N += J.T @ J / dot**2
    for m in range(WARP):
        N[len(names) + m, len(names) + m] += 1 / flat**2
    w = 1 / np.sqrt(np.diag(N))
    return dict(zip(unknown, np.sqrt(np.diag(np.linalg.inv(N * w[:, None] * w))) * w))


# -------------------------------------------------------------- dot optics

def circle_bias(diameter, distance, tilt, offset=0.0, focal=FOVEA_F):
    """px between the centroid of a projected disc and the projection of its center."""
    n = 2000; a = (np.arange(n) + 0.5) / n * 2 * math.pi
    def view(u, v):
        X, Z = offset + u * math.cos(tilt), distance + u * math.sin(tilt)
        return np.stack([focal * X / Z, focal * v / Z], -1)
    e = view(diameter / 2 * np.cos(a), diameter / 2 * np.sin(a)); e2 = np.roll(e, -1, 0)
    e0 = view(np.zeros(1), np.zeros(1))[0]; e, e2 = e - e0, e2 - e0
    cross = e[:, 0] * e2[:, 1] - e2[:, 0] * e[:, 1]
    return float(np.linalg.norm(((e + e2) * cross[:, None]).sum(0) / (3 * cross.sum())))


def edge_limit(diameter_px, contrast=150.0, read=2.0, blur=1.5):
    """Cramer-Rao sigma (px) of the center of a disc / of a saddle in a window as
    wide, in white noise `read` with an edge blurred by `blur` px (gray levels)."""
    n = int(diameter_px * 2) + 12; g = np.arange(n) - n / 2 + 0.5; X, Y = np.meshgrid(g, g)
    soft = lambda t: 0.5 * (1 + np.vectorize(math.erf)(t / blur / math.sqrt(2)))
    disc = soft(diameter_px / 2 - np.hypot(X, Y))
    saddle = soft(X) * soft(Y) + soft(-X) * soft(-Y)
    saddle[np.hypot(X, Y) > diameter_px / 2] = 0.5
    ring = soft(diameter_px / 2 - np.hypot(X, Y)) - soft(diameter_px / 3 - np.hypot(X, Y)) + soft(diameter_px / 6 - np.hypot(X, Y))
    out = {}
    for name, image in (("disc", disc), ("ring", ring), ("saddle", saddle)):
        gx = np.gradient(image * contrast, axis=1)
        if name == "saddle":
            gx[np.hypot(X, Y) > diameter_px / 2 - 2] = 0
        out[name] = read / math.sqrt(np.sum(gx**2))
    return out


# ----------------------------------------------------------------- reports

REPORT = ("wide.fx", "wide.cx", "wide.k1", "wide.k2", "wide.tx", "wide.ty", "wide.tz", "wide.ry", "wide.rz",
          "disp0.tx", "disp0.tz", "disp0.ry", "axis.a", "axis.nonorth",
          "L.tx", "L.ty", "L.tz", "L.f", "L.d", "L.rx", "L.ry", "L.rz", "L.gx0", "L.gy1", "L.incidence", "L.fold")
LABEL = {"wide.fx": "Wide focal length (px)", "wide.cx": "Wide principal point (px)", "wide.k1": "Wide k1", "wide.k2": "Wide k2",
         "wide.tx": "Wide lever arm x (mm)", "wide.ty": "Wide lever arm y (mm)", "wide.tz": "Wide lever arm z (mm)",
         "wide.ry": "Wide yaw in rig (mrad)", "wide.rz": "Wide roll in rig (mrad)", "disp0.tx": "Display x (mm)",
         "disp0.tz": "Display distance to rotation center (mm)", "disp0.ry": "Display yaw (mrad)", "axis.a": "Pan-tilt axis offset (mm)",
         "axis.nonorth": "Axis non-orthogonality (mrad)", "L.tx": "Mirror center x (mm)", "L.ty": "Mirror center y (mm)",
         "L.tz": "Mirror center z (mm)", "L.f": "Fovea focal length (%)", "L.d": "Camera-to-mirror distance d (mm)",
         "L.rx": "Eye rest pitch (mrad)", "L.ry": "Eye rest yaw (mrad)", "L.rz": "Eye rest roll (mrad)", "L.gx0": "Mirror gain x (%)", "L.gy1": "Mirror gain y (%)",
         "L.incidence": "Mirror incidence angle (mrad)", "L.fold": "Mirror fold azimuth (mrad)"}
SCENARIOS = {
    "frontal 1.5 m": dict(displays=((1500.0, 0.0),)),
    "frontal 3 m": dict(displays=((3000.0, 0.0),)),
    "frontal 5.7 m": dict(displays=((5700.0, 0.0),)),
    "1.5 + 3 m": dict(displays=((3000.0, 0.0), (1500.0, 0.0))),
    "4 + 5.7 m": dict(displays=((5700.0, 0.0), (4000.0, 0.0))),
    "3 m, 30° tilt": dict(displays=((3000.0, math.radians(30)),)),
    "3 m, 45° tilt": dict(displays=((3000.0, math.radians(45)),)),
}


def shown(name, sigma):
    """Mechanical units: mrad for angles, % for gains and the fovea focal length."""
    if name == "L.f":
        return sigma / FOVEA_F * 100
    if name.startswith("L.g"):
        return sigma / (V_RANGE * 5e-4) * 100
    return sigma * 1e3 if LABEL.get(name, "").endswith("(mrad)") else sigma


def verdict(ratio):
    return "pinned" if ratio <= 1 else "weak" if ratio <= 10 else "unobservable"


VARIANTS = {
    "base": {}, "dot .02": dict(dot=0.02), "dot .2": dict(dot=0.2), "plat .05": dict(platform=0.05e-3), "plat 1": dict(platform=1e-3),
    "mirr .05": dict(mirror=0.05e-3), "gear 0": dict(runout=1e-9, mesh=1e-9, electrical=1e-9), "rigid": dict(wobble=1e-6, play=1e-3), "flat 1mm": dict(flat=1.0),
}


NO_GEAR = dict(runout=1e-9, mesh=1e-9, electrical=1e-9)
FREE = dict(platform=1.0, **NO_GEAR)                # pan and tilt from the images alone
SIX = dict(FREE, wobble=1.0, play=1e3)              # no platform at all
# (platform noise, angle grid): what each way of driving the joint leaves unknown.
DRIVES = {
    "same-phase full steps, one direction": (dict(platform=0.1e-3, electrical=1e-9), SAME_PHASE),
    "any full step, one direction": (dict(platform=0.18e-3, electrical=1e-9), FULL_STEP),
    "microsteps, one direction": (dict(platform=0.15e-3), 0.0),
    "microsteps, both directions": (dict(platform=0.35e-3), 0.0),
    "microsteps, one direction, periodic map known": (dict(platform=0.15e-3, runout=0.1e-3, mesh=0.1e-3, electrical=0.1e-3), 0.0),
    "encoder-grade 0.03 mrad": (dict(platform=0.03e-3, **NO_GEAR), 0.0),
    "no reading, still two rigid axes": (FREE, 0.0),
    "no platform: six free numbers per pose": (SIX, 0.0),
}


def drive(load=0.06, mesh=0.012, runout=0.05):
    """mrad at the joint, by term, and the torque of a microstep over the holding
    torque. `load` is friction over holding torque."""
    full, radius = FULL_STEP * 1e3, 120 * 2 / (2 * math.pi)
    deadband = lambda x: math.asin(x) / (2 * math.pi) * 4 * full
    out = {"full step": full, "same-phase spacing": 4 * full, "step accuracy 5 %": 0.05 * full}
    out |= {f"deflection at {x:.0%} of holding torque": deadband(x) for x in (0.02, load, 0.1, 0.2, 0.3)}
    out |= {f"1/{n} step": full / n for n in (8, 16, 32, 128, 256)}
    out |= {f"{runout} mm runout of either pulley": runout / radius * 1e3, f"{mesh} mm tooth meshing": mesh / radius * 1e3}
    return out, {n: math.sin(math.pi / 2 / n) for n in (1, 8, 16, 32, 128, 256)}


def drive_tables(frontal, tilted):
    terms, torque = drive()
    print("\n6:1 belt drive, at the joint: mrad, wide px, fovea px")
    for k, v in terms.items():
        print(f"  {k:36} {v:8.3f} {v * 1e-3 * WIDE_F:8.2f} {v * 1e-3 * FOVEA_F:8.1f}")
    print("  torque of one microstep over holding torque:", ", ".join(f"1/{n} {t:.2%}" for n, t in torque.items()))
    e = terms["0.05 mm runout of either pulley"] * 1e-3
    print(f"  runout read as an angle scale over a short span: {e * 6:.2%} (motor pulley), {e:.2%} (joint pulley)")
    names = ("wide.fx", "wide.k1", "wide.tz", "disp0.tz", "L.tz", "L.d", "L.rx", "L.gx0")
    point = {}
    for title, base in (("frontal 3 m", frontal), ("3 m, 45° tilt", tilted)):
        for dot in (0.05, 0.2):
            print(f"\nplatform drive, {title}, dots {dot} px: fx px, k1, wide z, display z, mirror z, d mm, eye pitch mrad, gain % | fx px from one far dot and the angles alone")
            for k, (o, snap) in DRIVES.items():
                s = base if not snap else Study(replace(base.plan, snap=snap))
                q = s.sigma(replace(Noise(dot=dot), **o))[0]
                if snap not in point:
                    point[snap] = Study(Plan(layout="point", snap=snap))
                one = point[snap].sigma(replace(Noise(dot=dot), lever=1.0, **o))[0]["wide.fx"]
                print(f"  {k:46}" + " ".join(f"{shown(n, q[n]):9.3g}" for n in names) + f" | {one:8.3g}")
    print("\nplatform reading as a prior, no periodic error: fx px, k1 with 0.05 px dots at 45 degrees; 0.2 px; one dot and the angles alone")
    for p in (0.01, 0.03, 0.1, 0.3, 1, 1000):
        o = dict(platform=p * 1e-3, **NO_GEAR)
        a, b, c = tilted.sigma(Noise(**o))[0], tilted.sigma(Noise(dot=0.2, **o))[0], point[0.0].sigma(Noise(lever=1.0, **o))[0]
        print(f"  {p:>6} mrad  " + "   ".join(f"{q['wide.fx']:9.3f} {q['wide.k1']:.5f}" for q in (a, b, c)))


# ------------------------------------------------ the wide camera by itself

LENS = [f"wide.{n}" for n in ("fx", "fy", "cx", "cy", "k1", "k2", "p1", "p2")]


def field_map(P):
    """Pixel error over the whole sensor per unit of each intrinsic, with the best
    common rotation taken out (the camera's own orientation is another unknown)."""
    at = lambda x: (lambda n: x[P.at[n]])
    px, py = np.meshgrid(np.linspace(10, SIZE[0] - 10, 15), np.linspace(10, SIZE[1] - 10, 11))
    u = np.stack([(px.ravel() - 720) / WIDE_F, (py.ravel() - 540) / WIDE_F], -1)
    J = np.empty((2 * len(u), len(LENS)))
    for i, n in enumerate(LENS):
        h = P.tol[P.at[n]]; a, b = P.x.copy(), P.x.copy(); a[P.at[n]] += h; b[P.at[n]] -= h
        J[:, i] = ((lens(at(a), u) - lens(at(b), u)) / (2 * h)).ravel()
    x, y = u.T
    turn = WIDE_F * np.stack([np.stack([x * y, 1 + y * y], -1), np.stack([1 + x * x, x * y], -1), np.stack([-y, x], -1)], -1).reshape(-1, 3)
    out = lambda Z: Z - turn @ np.linalg.lstsq(turn, Z, rcond=None)[0]
    scale = np.column_stack([turn, (u * WIDE_F).ravel()])
    shape = lambda Z: Z - scale @ np.linalg.lstsq(scale, Z, rcond=None)[0]
    return out(J), shape(J)


def field_rms(P, C=None, step=None):
    """rms over the sensor of the 2D pixel error: (direction, distortion only)."""
    at = [P.at[n] for n in LENS]
    root = np.linalg.cholesky(C[np.ix_(at, at)] + 1e-30 * np.eye(len(at))) if step is None else step[at][:, None]
    return [math.sqrt(2 * np.sum((M @ root) ** 2) / len(M)) for M in field_map(P)]


def bowed(P, bow):
    """The pixel error of a panel bowed by `bow` mm from center to edge."""
    def error(f):
        z = np.zeros((len(f.dots), 3)); z[:, 2] = bow * (f.dots[:, 0] / (DISPLAY[0] / 2)) ** 2
        return project(P, P.x, f, offset=z) - project(P, P.x, f)
    return error


def ripple(P, mm):
    """A panel shape no low-order surface follows: two waves across the width."""
    def error(f):
        z = np.zeros((len(f.dots), 3)); z[:, 2] = mm * np.sin(4 * math.pi * f.dots[:, 0] / DISPLAY[0])
        return project(P, P.x, f, offset=z) - project(P, P.x, f)
    return error


def glass(P, thickness, index=1.5):
    """Refraction in a cover glass bonded to the pixels."""
    def error(f):
        get = lambda n: P.x[P.at[n]]
        X = display_points(get, f.display, f.dots)
        toward = np.empty_like(X)
        for pose in np.unique(f.pose):
            i = f.pose == pose; pan, tilt = f.platform[i][0]; square = rot("z", get("axis.nonorth"))
            a = np.array([0, 0, get("axis.a")]); eye = np.array([get("wide.t" + n) for n in "xyz"])
            toward[i] = rot("y", pan) @ (square @ rot("x", tilt) @ square.T @ (eye - a) + a) - X[i]
        q = tmul(euler([get(f"disp{f.display}.r{n}") for n in "xyz"]), toward)
        t = q[:, :2] / np.abs(q[:, 2:]); tan = np.linalg.norm(t, axis=1); sin = tan / np.hypot(1, tan) / index
        shift = thickness * (tan - sin / np.sqrt(1 - sin**2)) / np.maximum(tan, 1e-9)
        return project(P, P.x, f, offset=np.column_stack([-t * shift[:, None], np.zeros(len(t))])) - project(P, P.x, f)
    return error


def lens_misfit(P, k3=1.0, wave=0.0):
    """Lens shape the model lacks: a sixth-order term, a wave of 720 px."""
    def error(f):
        d = (project(P, P.x, f) - SIZE_CENTER) / WIDE_F; r2 = np.sum(d * d, 1)[:, None]
        return WIDE_F * d * k3 * r2**3 + wave * np.sin(2 * math.pi * WIDE_F * d / 720 + 0.7)
    return error


def wide_study(grid=10, extent=15.0, distance=3000.0, yaw=0.0, pitch=15.0, keep=False):
    e = math.radians(extent)
    return Study(Plan(displays=((distance, math.radians(yaw)),), grid=(grid, grid), extent=(e, min(e, 0.75 * e)), visits=0, pitch=pitch), keep=keep)


BUNDLES = {
    "a six free numbers per view": SIX, "b two axes, angles free": FREE,
    "b two axes without play": dict(FREE, wobble=1e-6, play=1e-3),
    "c with a 1 mrad reading": dict(NO_GEAR, platform=1e-3), "c with a 0.3 mrad reading": dict(NO_GEAR, platform=0.3e-3),
}


def wide_row(study, noise):
    C, _ = study.covariance(noise)
    q = {n: math.sqrt(C[study.P.at[n], study.P.at[n]]) for n in LENS}
    direction, shape = field_rms(study.P, C)
    return (f"fx {q['wide.fx']:7.3f} px {q['wide.fx'] / WIDE_F:.1e}  cx {q['wide.cx']:6.3f} px  distortion {shape:.4f} px {shape / WIDE_F * 1e3:.4f} mrad  "
            f"direction {direction:.4f} px {direction / WIDE_F * 1e3:.4f} mrad {direction / WIDE_F * FOVEA_F:.2f} fovea px")


def wide_budget(study, noise):
    """(direction, distortion-only, residual rms) in wide px of each floor."""
    P, out = study.P, {}
    for dot in (0.02, 0.05):
        out[f"dot noise {dot} px"] = (*field_rms(P, study.covariance(replace(noise, dot=dot, flat=1e-9))[0]), dot)
    rigid = replace(noise, flat=1e-9)
    cases = {"panel bow 0.1 mm, not fitted": (rigid, bowed(P, 0.1)), "panel bow 0.5 mm, not fitted": (rigid, bowed(P, 0.5)),
             "panel bow 0.5 mm, fitted": (replace(noise, flat=1.0), bowed(P, 0.5)), "panel ripple 0.05 mm, surface fitted": (replace(noise, flat=1.0), ripple(P, 0.05)),
             "cover glass 1 mm": (rigid, glass(P, 1.0)), "cover glass 3 mm": (rigid, glass(P, 3.0)),
             "lens: k3 = 1 missing": (rigid, lens_misfit(P)), "lens: 0.05 px wave": (rigid, lens_misfit(P, 0, 0.05))}
    for k, (n, error) in cases.items():
        step, left = study.bias(n, error)
        out[k] = (*field_rms(P, step=step), left)
    return out


def combined(budget):
    names = ("dot noise 0.05 px", "panel bow 0.5 mm, fitted", "panel ripple 0.05 mm, surface fitted", "cover glass 1 mm", "lens: 0.05 px wave")
    return [math.sqrt(sum(budget[n][i] ** 2 for n in names)) for i in range(3)]


def wide_tables():
    noise = Noise(**FREE)
    print("\nwide camera alone, 1 sigma, direction error over the whole sensor after the best rotation")
    main = {yaw: wide_study(yaw=yaw, keep=True) for yaw in (0.0, 30.0)}
    for yaw, s in main.items():
        print(f"100 views, ±15°, 3 m, display yaw {yaw:.0f}°, {s.count / s.poses:.0f} dots per view")
        for k, o in BUNDLES.items():
            for dot in (0.02, 0.05):
                print(f"  {k:30} {dot} px  " + wide_row(s, Noise(dot=dot, **o)))
    print("views, range, distance (0.05 px dots)")
    for label, kw in {"25 views": dict(grid=5), "100 views": {}, "400 views": dict(grid=20), "±5°": dict(extent=5), "±10°": dict(extent=10),
                      "±25° at 3 m": dict(extent=25), "±25° at 1.5 m": dict(extent=25, distance=1500.0), "±35° at 0.9 m": dict(extent=35, distance=900.0), "±15° at 1.5 m": dict(distance=1500.0)}.items():
        s = wide_study(**kw)
        for k in ("a six free numbers per view", "b two axes, angles free"):
            print(f"  {label:14} {s.count / s.poses:4.0f} dots  {k[:1]} " + wide_row(s, Noise(**BUNDLES[k])))
    floors = {"3 m": main[0.0], "3 m, yaw 30°": main[30.0], "1.5 m": wide_study(distance=1500.0, keep=True)}
    for k in ("a six free numbers per view", "b two axes, angles free"):
        for where, s in floors.items():
            print(f"floors, {where}, bundle {k}: direction px / mrad / fovea px, distortion px, residual px per axis")
            b = wide_budget(s, Noise(**BUNDLES[k])); b["combined"] = combined(b)
            for n, (d, shape, left) in b.items():
                print(f"  {n:40} {d:.4f} {d / WIDE_F * 1e3:.4f} {d / WIDE_F * FOVEA_F:.2f}   {shape:.4f}   {left:.4f}")


def tables():
    base = Noise()
    studies = {k: Study(Plan(**v)) for k, v in SCENARIOS.items()}
    studies["3 m, no pitch"] = Study(Plan(**SCENARIOS["frontal 3 m"]), metric=False)
    for k, s in studies.items():
        print(f"# {k}: {s.poses} platform poses, {s.visits} mirror visits, {s.count} dots")
    sig = {k: s.sigma(base) for k, s in studies.items()}
    P = studies["frontal 3 m"].P
    print("\n1 sigma, dots 0.05 px, platform 0.3 mrad, mirror 0.3 mrad, flat 0.1 mm, belt drive")
    print(f"{'':42}" + "".join(f"{k:>15}" for k in studies))
    for n in REPORT:
        print(f"{LABEL[n]:42}" + "".join(f"{shown(n, s[0][n]):>13.3g} {verdict(s[0][n] / P.tol[P.at[n]])[0]}" for s in sig.values()))
    for k in ("frontal 3 m", "1.5 + 3 m", "3 m, 45° tilt"):
        s = studies[k]
        print(f"\n{k}: one noise at a time, and the shares at the base noise")
        var = {v: s.sigma(replace(base, **o))[0] for v, o in VARIANTS.items()}
        shares = [c for c in sig[k][1] if c != "weak"]
        print(f"{'':42}" + "".join(f"{v:>10}" for v in var) + " |" + "".join(f"{c:>10}" for c in shares))
        for n in REPORT:
            print(f"{LABEL[n]:42}" + "".join(f"{shown(n, v[n]):>10.3g}" for v in var.values()) + " |" + "".join(f"{shown(n, sig[k][1][c][n]):>10.3g}" for c in shares))
    print("\nweakest directions (information in tolerance units, < 1 is looser than the tolerance)")
    for k, s in studies.items():
        for title, free in (("mechanical priors", ()), ("no mechanical priors", ("decentre", "surface"))):
            w, U, names = s.spectrum(base, free)
            print(f"{k}, {title}: {len(w)} unknowns, {np.sum(w >= 1)} within tolerance, {np.sum((w < 1) & (w >= 0.1))} weak, {np.sum(w < 0.1)} below a tenth; smallest {np.round(w[:6], 4)}")
            for j in range(3):
                top = np.argsort(-abs(U[:, j]))[:5]
                print("    ", w[j].round(5), ", ".join(f"{names[i]} {U[i, j]:+.2f}" for i in top))
    drive_tables(studies["frontal 3 m"], studies["3 m, 45° tilt"])
    wide_tables()
    print("\nplanar calibration, free poses")
    for dot in (0.02, 0.05, 0.2):
        for corners in ((9, 6), (29, 15)):
            z = np.mean([[zhang_sigma(dot, corners=corners, seed=s)[n] for n in ("wide.fx", "wide.cx", "wide.k1", "wide.k2")] for s in range(4)], 0)
            print(f"  dot {dot}, {corners}: fx {z[0]:.3f} px, cx {z[1]:.3f} px, k1 {z[2]:.5f}, k2 {z[3]:.4f}")
    print("\nd of 10 / 40 / 80 / 300 mm: sigma(d)")
    for k in ("frontal 3 m", "1.5 + 3 m", "4 + 5.7 m", "3 m, 45° tilt"):
        print(f"  {k}: " + ", ".join(f"{Study(Plan(**SCENARIOS[k]), d=d).sigma(base)[0]['L.d']:.3g}" for d in (10.0, 40.0, 80.0, 300.0)))
    print("\nwithout the mechanical priors (1 mm decentre, 0.5 mm mirror surface to pivot): sigma of d, mirror center z, surface, decentre x, mm")
    for k in ("frontal 3 m", "1.5 + 3 m", "4 + 5.7 m", "3 m, 45° tilt"):
        q = studies[k].sigma(base, ("decentre", "surface"))[0]
        print(f"  {k}: " + ", ".join(f"{q[n]:.3g}" for n in ("L.d", "L.tz", "L.s", "L.ex")))
    print("\ndots against markers")
    for title, s, n in marker_cases(base):
        q = s.sigma(n)[0]
        print(f"  {title:46}" + "  ".join(f"{m} {shown(m, q[m]):.3g}" for m in ("wide.fx", "wide.k1", "disp0.tz", "L.tz", "L.f", "L.d", "L.gx0", "L.rz")))
    print("\ncircle center bias, px")
    for f, name in ((FOVEA_F, "fovea"), (WIDE_F, "wide")):
        for dia in (7.5, 15.0, 30.0):
            for z in (1500.0, 3000.0, 5700.0):
                print(f"  {name} {dia} mm at {z / 1000} m: " + ", ".join(f"{t}° {circle_bias(dia, z, math.radians(t), focal=f):.4f}" for t in (10, 30, 45)))
    for d in (8, 16, 40, 75, 150):
        print(f"  {d} px feature, limit in px:", {k: round(v, 5) for k, v in edge_limit(d).items()})
    for z in (1500, 3000, 5700):
        print(f"  27 inch 4K pixel 0.155 mm at {z / 1000} m: {0.1554 / z * FOVEA_F:.2f} fovea px, subpixel {0.0518 / z * FOVEA_F:.2f}; 1440p {0.2331 / z * FOVEA_F:.2f}; 1080p {0.311 / z * FOVEA_F:.2f}; wide 4K {0.1554 / z * WIDE_F:.2f}")


def marker_cases(base, scenario="3 m, 45° tilt"):
    d = SCENARIOS[scenario]["displays"]
    today = Study(Plan(displays=d, layout="markers"))
    one, many = Study(Plan(displays=d, visits=1)), Study(Plan(displays=d))
    low = replace(base, platform=0.05e-3, mirror=0.05e-3, runout=0.05e-3, mesh=0.05e-3, electrical=0.05e-3, wobble=0.01e-3, play=0.01)
    out = []
    for mech, n in (("", base), (", quiet mechanics", low)):
        out += [(f"markers 0.2 px{mech}", today, replace(n, dot=0.2)), (f"markers 0.1 px{mech}", today, replace(n, dot=0.1)),
                (f"dots 0.05 px, 1 visit{mech}", one, n), (f"dots 0.05 px, 5 visits{mech}", many, n), (f"dots 0.02 px, 5 visits{mech}", many, replace(n, dot=0.02))]
    return out


# ----------------------------------------------------------------- figures

def figures(folder):
    import os
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    plt.rcParams.update({"font.size": 11, "axes.spines.top": False, "axes.spines.right": False, "figure.facecolor": "white"})
    base = Noise(); os.makedirs(folder, exist_ok=True)
    save = lambda fig, name: (fig.savefig(os.path.join(folder, name), dpi=150, bbox_inches="tight"), plt.close(fig))

    studies = {k: Study(Plan(**v)) for k, v in SCENARIOS.items()}
    studies["3 m, no pitch"] = Study(Plan(**SCENARIOS["frontal 3 m"]), metric=False)
    P = studies["frontal 3 m"].P
    S = np.array([[s.sigma(base)[0][n] for s in studies.values()] for n in REPORT])
    ratio = S / P.tol[[P.at[n] for n in REPORT]][:, None]
    fig, ax = plt.subplots(figsize=(11, 10))
    im = ax.imshow(np.log10(ratio), cmap="RdBu_r", vmin=-2, vmax=2, aspect="auto")
    for i, n in enumerate(REPORT):
        for j in range(len(studies)):
            v = np.log10(ratio[i, j]); ax.text(j, i, f"{shown(n, S[i, j]):.2g}", ha="center", va="center", color="white" if abs(v) > 1.2 else "black", fontsize=10)
    ax.set_xticks(range(len(studies)), [k.replace(", ", ",\n").replace("frontal ", "frontal\n") for k in studies]); ax.xaxis.tick_top(); ax.set_yticks(range(len(REPORT)), [LABEL[n] for n in REPORT])
    ax.tick_params(length=0); [ax.spines[s].set_visible(False) for s in ax.spines]
    bar = fig.colorbar(im, ax=ax, shrink=0.5, ticks=[-2, -1, 0, 1, 2]); bar.ax.set_yticklabels(["100× tighter", "10× tighter", "at tolerance", "10× looser", "100× looser"])
    fig.suptitle("Simulated 1σ of each unknown (dots 0.05 px, platform 0.3 mrad, mirror 0.3 mrad)", y=0.99)
    save(fig, "observability.png")

    fig, ax = plt.subplots(figsize=(8, 5))
    for label, near, color in (("Two distances, far one at 3 m", 3000.0, "#2a78d6"), ("Two distances, far one at 5.7 m", 5700.0, "#1baf7a")):
        gaps = np.array([0.05, 0.1, 0.2, 0.4, 0.8, 1.5]) * 1000
        ax.plot(gaps, [Study(Plan(displays=((near, 0.0), (near - g, 0.0)))).sigma(base)[0]["L.d"] for g in gaps], "o-", color=color, label=label)
    spans, tilts = [], []
    for deg in (5, 10, 20, 30, 45):
        spans.append(DISPLAY[0] * math.sin(math.radians(deg))); tilts.append(Study(Plan(displays=((3000.0, math.radians(deg)),))).sigma(base)[0]["L.d"])
    ax.plot(spans, tilts, "s-", color="#eda100", label="One distance, 3 m, display tilted 5–45°")
    ax.axhline(studies["frontal 3 m"].sigma(base)[0]["L.d"], color="#777", ls="--", label="One frontal distance, 3 m")
    ax.set_xscale("log"); ax.set_yscale("log"); ax.set_xlabel("Depth span of the dots (mm)"); ax.set_ylabel("1σ of d (mm)"); ax.legend(frameon=False); ax.grid(alpha=0.25, which="major")
    ax.set_title("Depth diversity pins the camera-to-mirror distance", loc="left"); save(fig, "sigma-d.png")

    cases = marker_cases(base); names = ("wide.fx", "disp0.tz", "L.tz", "L.d", "L.f", "L.gx0")
    fig, axes = plt.subplots(1, 2, figsize=(12, 5), sharey=True)
    colors = ["#c9c8c2", "#8f8e88", "#9ec5f4", "#2a78d6", "#104281"]
    for ax, half, title in ((axes[0], cases[:5], "Mechanics as measured (0.3 mrad)"), (axes[1], cases[5:], "Quiet mechanics (0.05 mrad)")):
        ref = half[0][1].sigma(half[0][2])[0]
        for i, (label, s, n) in enumerate(half):
            q = s.sigma(n)[0]; ax.bar(np.arange(len(names)) + (i - 2) * 0.16, [ref[m] / q[m] for m in names], 0.14, color=colors[i], label=label.split(", quiet")[0])
        ax.set_xticks(range(len(names)), ["Wide\nfocal", "Display\ndistance", "Mirror\ncenter z", "d", "Fovea\nfocal", "Mirror\ngain"]); ax.set_yscale("log"); ax.axhline(1, color="#777", lw=0.8); ax.set_title(title, loc="left"); ax.grid(alpha=0.25, axis="y")
    axes[0].set_ylabel("Times tighter than markers at 0.2 px"); axes[0].legend(frameon=False, fontsize=9)
    save(fig, "dots-vs-markers.png")

    s = wide_study(distance=1500.0, keep=True); b = wide_budget(s, Noise(**FREE)); b["combined (fitted panel, 0.05 px, 1 mm glass)"] = combined(b)
    names = list(b)[::-1]; values = [b[n][0] / WIDE_F * 1e3 for n in names]
    fig, ax = plt.subplots(figsize=(9, 5))
    ax.barh(names, values, color=["#104281"] + ["#2a78d6"] * (len(names) - 1))
    for i, v in enumerate(values):
        ax.text(v * 1.08, i, f"{v:.3g} mrad = {v * 1e-3 * FOVEA_F:.2g} fovea px", va="center", fontsize=9)
    ax.set_xscale("log"); ax.set_xlim(right=max(values) * 8); ax.set_xlabel("Direction error over the wide field, rms (mrad)")
    ax.set_title("Wide camera from the dots, platform angles free (100 views at 1.5 m, simulated)", loc="left"); save(fig, "wide-floors.png")


def main():
    a = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    a.add_argument("command", choices=("tables", "figures")); a.add_argument("folder", nargs="?")
    o = a.parse_args()
    if o.command == "tables":
        tables()
    elif o.folder:
        figures(o.folder)
    else:
        sys.exit("figures needs a folder")


if __name__ == "__main__":
    main()
