// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <cstdint>

#include <Protocol/Packet.h>

#include "Refusal.h"

// Periodic tables run independently for the left and right mirrors. Each
// tick commits one paired DAC write, then services markers in both lanes.
namespace Trajectory {

using Packet::Command::CaptureResult;
using Packet::Command::Microseconds;
using Packet::Command::Timestamp;
using Packet::Command::TrajectorySample;

// Teensy 4.0: the sample pool lives in DMAMEM (RAM2, 512 KB): 4096 x 20 B =
// 80 KiB. Compact uniform storage is an additional four fixed 2048 x 8B
// slots (64 KiB), one per table ID. Both formats share the same IDs.
constexpr uint8_t MAX_TABLES =
    Protocol::Limits::TABLES; // table ids 0..MAX_TABLES-1
constexpr uint16_t MAX_SAMPLES =
    Protocol::Limits::TABLE_SAMPLES; // total across all tables
constexpr uint16_t MAX_UNIFORM_SAMPLES =
    Protocol::Limits::UNIFORM_SAMPLES; // each of four fixed compact slots
constexpr uint16_t MAX_MARKERS =
    Protocol::Limits::MARKERS; // per table (marker 0..MAX_MARKERS-1)

// Each returns nullptr on success, or a REJ reason (static storage).
Outcome begin(uint8_t id, uint16_t sampleCount, Microseconds period,
              uint8_t flags, bool uniform = false);
// `samples` points at `count` packed TrajectorySamples (may be unaligned).
Outcome data(uint8_t id, uint16_t firstIndex, uint8_t count,
             const uint8_t *samples, bool uniform = false);
Outcome mark(uint8_t id, uint8_t marker, Microseconds offset, uint8_t cameras,
             Microseconds pulse);
Outcome commit(uint8_t id);
// tStart == 0 -> now. cycles == 0 -> forever. One running table per eye.
Outcome start(uint8_t id, Timestamp tStart, uint32_t cycles);
Outcome trim(uint8_t id, uint32_t cycle, int32_t delayNs);
Outcome stop(uint8_t id);
// Stops the table first if it is the running one. Deleting a free id is a
// no-op success.
Outcome remove(uint8_t id);

// True while a trajectory is armed or playing (it owns the DAC).
bool running();
bool poolAvailable();
TrajectorySample *visitPool(uint8_t bank);
void interpolateVisit(uint8_t bank, uint16_t count, Microseconds period,
                      Microseconds elapsed,
                      Packet::Command::MirrorPosition &left,
                      Packet::Command::MirrorPosition &right);
// Cancel playback and release all tables and visit banks on disarm.
void clear();
void tick();

// Completion sink: sends one `SYN CMD_TRAJECTORY` TrajectoryFrame push.
// Used by Capture.cpp for marker-originated captures and by tick() for BUSY /
// ENDED. `status` is a Packet::Command::TrajectoryFrame::Status.
void push(uint8_t id, uint16_t marker, uint32_t cycle, uint8_t status,
          const CaptureResult &result);

} // namespace Trajectory
