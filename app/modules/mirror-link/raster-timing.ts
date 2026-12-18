// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
import type { ScanProfile } from './contract';
import type { WindowMarker } from './scan';

type RasterFields = Pick<ScanProfile, 'zigzag_rows' | 'zigzag_row_duration_us' |
    'zigzag_row_blank_us' | 'zigzag_flyback_blank_us' | 'zigzag_batch_rows'>;

/** One raster clock for marker generation, camera limits, lock and display.
 * Start-to-start spacing includes flyback after the short tail. End-to-end
 * spacing into the tail does not. No knots or voltage samples are needed. */
export function rasterTiming(p: RasterFields, batchRows = p.zigzag_batch_rows || p.zigzag_rows) {
    const rows = p.zigzag_rows;
    const strideUs = p.zigzag_row_duration_us + p.zigzag_row_blank_us;
    const periodUs = rows * strideUs + p.zigzag_flyback_blank_us;
    const batches = Math.ceil(rows / batchRows);
    const intervalUs = batchRows * strideUs;
    const tailRows = rows - (batches - 1) * batchRows;
    const wrapUs = tailRows * strideUs + p.zigzag_flyback_blank_us;
    const minEndSpacingUs = batches === 1 ? periodUs : tailRows * strideUs;
    return { rows, strideUs, periodUs, batchRows, batches, intervalUs, tailRows, wrapUs, minEndSpacingUs };
}

export function rasterMarkers(p: RasterFields): WindowMarker[] {
    const { batches, intervalUs, strideUs, tailRows } = rasterTiming(p);
    return Array.from({ length: batches }, (_, i) => ({
        tOffsetUs: i * intervalUs,
        pulseUs: (i + 1 === batches ? tailRows * strideUs : intervalUs) - p.zigzag_row_blank_us,
    }));
}

export function rasterPhaseRad(p: ScanProfile) {
    const { strideUs, periodUs } = rasterTiming(p);
    return (2 * Math.PI * p.zigzag_row_phase + p.zigzag_phase) * strideUs / periodUs;
}

export function zigzagMetadata(p: ScanProfile) {
    const { periodUs, rows, strideUs, batchRows, batches } = rasterTiming(p);
    return {
        period_us: periodUs, row_count: rows,
        row_duration_us: p.zigzag_row_duration_us, row_blank_us: p.zigzag_row_blank_us,
        flyback_blank_us: p.zigzag_flyback_blank_us, row_stride_us: strideUs,
        batch_rows: batchRows, batch_count: batches, ambient: p.zigzag_ambient,
        amp_x_deg: p.zigzag_amp_x, amp_y_deg: p.zigzag_amp_y,
        row_phase: p.zigzag_row_phase, phase_rad: p.zigzag_phase,
    };
}
