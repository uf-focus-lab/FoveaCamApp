"""Render reproducible camera inputs for verify-virtual-mirror-link.mjs."""

import argparse
import json
from pathlib import Path

import numpy as np
from mirrorlinksim import codecs, constants, mirror, render, scenes
from mirrorlinksim.emitters import point_emitter


SHAPE = (1080, 1440)
SEED = 20261121
# Model preview gain before quantizing the recorded electrons to 8-bit camera data.
PREVIEW_GAIN = 8


def sweeps(rows, columns, span, pitch, axis, hz, rng):
    """Sample the linear portion of a sweep after retrace has ended."""
    period = 1 / hz
    time = mirror.time_grid(period, 4096)
    along = span * (time / period - 0.5)
    x, y = axis
    trajectory = mirror.Trajectory(time, x * along, y * along)
    chips = rng.integers(0, 2, size=(rows, columns))
    chips[:, [0, -1]] = 1
    emitters = []
    for row in range(rows):
        offset = (row - (rows - 1) / 2) * pitch
        emitters.append(point_emitter(chips[row], period, 18, size_m=0.001,
                                      pos_px=(-y * offset, x * offset)))
    frame = render.render_global(emitters, trajectory, period, SHAPE, background=3500, rng=rng)
    return frame["image"]


def checker(rng):
    """A 16-LED strip strobed during a 14-position scan with alternating parity."""
    rows, columns, hz = 14, 16, 47.25
    period = 1 / hz
    time = mirror.time_grid(period, rows * 128)
    trajectory = mirror.Trajectory(time, np.zeros_like(time), 630 * (time / period - 0.5))
    emitters = []
    for column in range(columns):
        chips = np.zeros(rows * 16)
        chips[np.arange(column % 2, rows, 2) * 16 + 7] = 1
        emitters.append(point_emitter(chips, period, 18, size_m=0.001,
                                      pos_px=((column - 7.5) * 49, 0)))
    frame = render.render_global(emitters, trajectory, period, SHAPE, background=3500, rng=rng)
    centers = [
        [SHAPE[1] / 2 + (column - 7.5) * 49,
         SHAPE[0] / 2 + 630 * ((row + 7.5 / 16) / rows - 0.5)]
        for column in range(columns)
        for row in range(column % 2, rows, 2)
    ]
    return frame["image"], centers


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("out", type=Path)
    args = parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    rng = np.random.default_rng(SEED)
    frames = {}

    def save(name, image, **metadata):
        filename = name + ".gray"
        digital = image * (255 * PREVIEW_GAIN / constants.FULL_WELL_E)
        np.round(np.clip(digital, 0, 255)).astype(np.uint8).tofile(args.out / filename)
        frames[name] = dict(file=filename, width=SHAPE[1], height=SHAPE[0], **metadata)

    save("wide", sweeps(10, 32, 1300, 57, (1, 0), 47.25, rng),
         role="L", hz=47.25, axis={"x": 1, "y": 0})
    save("tall", sweeps(8, 35, 1000, 144, (0, 1), 52.75, rng),
         role="R", hz=52.75, axis={"x": 0, "y": 1})
    ring_chips = codecs.encode_frame(b"SIM")
    full = scenes.ring_scene(ring_chips, d_m=20, scan_hz=47.25, r_deg=0.6,
                             ambient=70, rng=rng, phase=.022, shape=SHAPE)
    save("ring", full["image"], role="L", hz=47.25, text="SIM")
    clipped = render.render_global([full["emitter"]], full["traj"], full["exposure_s"], SHAPE,
                                   center=(110, 540), background=3500, rng=rng)
    save("partial-ring", clipped["image"], role="R", hz=47.25)
    checker_image, checker_centers = checker(rng)
    save("checker", checker_image, role="R", hz=47.25, centers=checker_centers,
         trajectory=dict(scanAxis=dict(x=0, y=1), stripAxis=dict(x=1, y=0), rows=14, columns=16))
    blank = render.render_global([], full["traj"], full["exposure_s"], SHAPE, background=3500, rng=rng)
    save("blank", blank["image"], role="L", hz=47.25, axis={"x": 1, "y": 0})
    (args.out / "frames.json").write_text(
        json.dumps(dict(generator="MirrorLinkSim", seed=SEED, previewGain=PREVIEW_GAIN, frames=frames), indent=2) + "\n"
    )


if __name__ == "__main__":
    main()
