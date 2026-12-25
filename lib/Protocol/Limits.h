// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <cstdint>

// Every limit the firmware enforces and the host must respect. Native code
// exports this table to JS as Protocol.Limits.
//
// Positions are `d`: a signed DAC-code offset per axis. The electrode pair of
// an axis is driven at bias + d and bias - d, so d = Vdiff * 65535 / 400.
namespace Protocol::Limits {
// Host silence after which the MCU disarms itself.
constexpr uint32_t LEASE_US = 3'000'000;

constexpr uint16_t DAC_MAX = 65535;
constexpr uint16_t DAC_FULL_SCALE_VOLTS = 200;
constexpr float D_PER_VOLT = DAC_MAX / (2.0f * DAC_FULL_SCALE_VOLTS);

// Differential drive range of one axis.
constexpr uint16_t DIFFERENTIAL_VOLTS = 170;
constexpr int16_t D_MAX =
    int16_t(uint32_t(DIFFERENTIAL_VOLTS) * DAC_MAX / (2 * DAC_FULL_SCALE_VOLTS));

// DAC code of the boot bias: 90 V on the 0-200 V rails. BIAS accepts codes
// that keep bias +/- D_MAX on the rails.
constexpr uint16_t NEUTRAL_BIAS = 29490;
// Widest differential offset that keeps both electrodes on the rails.
constexpr int32_t railD(uint16_t bias) { return bias < DAC_MAX - bias ? bias : DAC_MAX - bias; }
constexpr uint16_t BIAS_MIN = D_MAX;
constexpr uint16_t BIAS_MAX = DAC_MAX - D_MAX;

// Differential slew cap, 8 V/ms.
constexpr uint32_t SLEW_D_PER_MS = 1310;
// Reaching the slew cap from rest takes at least 1 ms.
constexpr uint32_t ACCELERATION_D_PER_MS2 = SLEW_D_PER_MS;
// The lifted profile's slew and acceleration caps, 16 V/ms and 6 V/ms²: the
// fastest measured on the rig at which no hop on any axis rings more than
// 2 px rms 2-10 ms after landing.
constexpr uint32_t LIFTED_SLEW_D_PER_MS = 2621;
constexpr uint32_t LIFTED_ACCELERATION_D_PER_MS2 = 983;

// Playback tick.
constexpr uint32_t TICK_HZ = 20'000;
constexpr uint32_t TICK_US = 1'000'000 / TICK_HZ;
// A tick starting later than this is a fault and starts the brake.
constexpr uint32_t TICK_TOLERANCE_US = TICK_US / 2;
// Largest change of d the guard admits in one tick.
constexpr uint32_t STEP_PER_TICK_D = SLEW_D_PER_MS * TICK_US / 1000 + 1;
// Largest velocity step at a segment join: the acceleration cap over one tick.
constexpr uint32_t JOIN_STEP_D_PER_MS = ACCELERATION_D_PER_MS2 * TICK_US / 1000;
constexpr uint32_t LIFTED_JOIN_STEP_D_PER_MS = LIFTED_ACCELERATION_D_PER_MS2 * TICK_US / 1000;

// Segments queued per lane.
constexpr uint16_t LANE_SEGMENTS = 4096;
constexpr uint8_t SEGMENTS_PER_PACKET = 16;
constexpr uint16_t REPEATS_PER_PACKET = 256;
// A SEGMENTS splice must start at least this far after `now`.
constexpr uint32_t SPLICE_LEAD_US = 200;

constexpr uint16_t TRIGGER_QUEUE = 256;
constexpr uint8_t TRIGGERS_PER_PACKET = 15;
// A trigger later than this past its open time fails with Late.
constexpr uint32_t TRIGGER_TOLERANCE_US = 100;
// A trigger fails when no complete strobe arrives within pulse + margin.
constexpr uint32_t STROBE_MARGIN_US = 5000;

// Baseline hardware filter (FCLK = FCLK_PER_FILTER_HZ x filter).
constexpr uint16_t BASELINE_FILTER_HZ = 120;
constexpr uint16_t FCLK_PER_FILTER_HZ = 60;
// Lifted profile: the widest filter setting the clock runs at, and how far
// past its static travel at the record's voltage limit the guard lets the
// mirror swing, as a fraction of that travel.
constexpr uint16_t LIFTED_FILTER_HZ_MAX = 5000;
constexpr float LIFTED_OVERSHOOT = 0.05f;

// Minimum interval between commands with physical or wear cost.
constexpr uint32_t ENABLE_INTERVAL_US = 500'000;
constexpr uint32_t BIAS_INTERVAL_US = 100'000;
constexpr uint32_t STORE_COMMIT_INTERVAL_US = 100'000;
constexpr uint32_t BIND_INTERVAL_US = 100'000;

// A request reaches the controller whole within this time of its first byte.
constexpr uint32_t FRAME_TIMEOUT_US = 100'000;

// Consecutive watchdog resets after which the store and the lifted profile
// are ignored.
constexpr uint8_t WATCHDOG_RESETS_SAFE = 3;

// Record store.
constexpr uint16_t STORE_RECORD_BYTES = 512;
constexpr uint8_t STORE_RECORDS = 16;
constexpr uint8_t STORE_CHUNK_BYTES = 224;
constexpr uint8_t STORE_LIST_ENTRIES = 7;
} // namespace Protocol::Limits
