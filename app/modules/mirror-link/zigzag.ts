// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// MIT license.
import type { ScanProfile } from './contract';

// A cubic solves the double-integrator transfer with minimum integrated
// squared acceleration for fixed positions, velocities and duration.
export function transfer(start: number, end: number, startSpeed: number, endSpeed: number, duration: number, f: number) {
    const h = f * f * (3 - 2 * f);
    return start + h * (end - start) +
        duration * f * (1 - f) * ((1 - f) * startSpeed - f * endSpeed);
}

/** The four ends of the first and last exposed rows, in perimeter order. */
export function zigzagZone(p: ScanProfile) {
    if (p.scan_mode !== "zigzag") return null;
    const x = p.zigzag_amp_x * Math.PI / 180;
    const y = p.zigzag_rows === 1 ? 0 : p.zigzag_amp_y * Math.PI / 180;
    return [{ x: -x, y: -y }, { x, y: -y }, { x, y }, { x: -x, y }];
}
