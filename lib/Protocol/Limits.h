// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <cstdint>

// Every limit the firmware enforces and the host must respect. Native code
// exports this table to JS as Protocol.Limits.
namespace Protocol::Limits {
// Host silence after which the MCU disarms itself.
constexpr uint32_t LEASE_US = 3'000'000;
// Mirror low-pass filter (FCLK = 60 x LPF).
constexpr uint16_t LPF_HZ = 120;
// DAC code of the boot bias: 90 V on the 0-200 V rails.
constexpr uint16_t NEUTRAL_BIAS = 29490;
// Each differential pair (channels 0/1 and 2/3) must centre on the bias
// within this many DAC codes.
constexpr uint16_t COMMON_MODE_TOLERANCE = 2;

constexpr uint8_t CAPTURE_QUEUE = 8;
// A capture fails when no complete strobe arrives within pulse + margin.
constexpr uint32_t STROBE_MARGIN_US = 5000;

constexpr uint8_t TABLES = 4;
constexpr uint16_t TABLE_SAMPLES = 4096;
constexpr uint16_t UNIFORM_SAMPLES = 2048;
// Two timestamped records per cubic segment, drawn from the shared pool.
constexpr uint16_t CUBIC_SAMPLES = 2048;
constexpr uint8_t VISIT_MARKERS = 8;
constexpr uint16_t MARKERS = 256;
// A cyclic cubic scan can adjust its phase only during a clear return.
constexpr int32_t TRIM_MAX_NS = 300'000;
constexpr uint32_t TRIM_MIN_PERIOD_US = 30'000;
constexpr uint32_t TRIM_SPAN_US = 16'000;
constexpr uint32_t TRIM_GUARD_US = 1'000;
constexpr uint32_t TRIM_CLEAR_US = TRIM_SPAN_US + 2 * TRIM_GUARD_US;
constexpr uint8_t CHUNK_SAMPLES = 12;
constexpr uint8_t UNIFORM_CHUNK_SAMPLES = 30;

constexpr uint16_t VISIT_SAMPLES = 2048;
constexpr uint8_t VISIT_CHUNK_SAMPLES = 11;
constexpr uint32_t VISIT_MAX_DURATION_US = 10'000'000;
constexpr uint16_t VISIT_MAX_TOLERANCE_US = 5000;
constexpr uint16_t VISIT_CACHE_SAMPLES = 1024;
constexpr uint8_t VISIT_CACHE_SLOTS = 6;
// The successor may move the mirrors this long before the predecessor's
// last shutter closes.
constexpr uint32_t MIRROR_LEAD_US = 5350;
// A successor's first trigger keeps this gap after the predecessor's release.
constexpr uint32_t VISIT_TRIGGER_GAP_US = 2000;
} // namespace Protocol::Limits
