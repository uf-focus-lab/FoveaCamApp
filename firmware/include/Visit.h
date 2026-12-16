// Copyright (c) 2026 Yuxuan Zhang. MIT license.
#pragma once

#include <Protocol/Packet.h>

#include "Refusal.h"

namespace Visit {
using Packet::Command::CaptureResult;
using namespace Packet::Visit;
constexpr uint16_t MAX_SAMPLES = Protocol::Limits::VISIT_SAMPLES;
constexpr Microseconds MAX_DURATION = Protocol::Limits::VISIT_MAX_DURATION_US;

bool reserved();
uint32_t activeRun();
Outcome handle(Packet::Command::Trajectory::Inflated packet, Status &out);
void tick();
void reset();
void completed(uint32_t visit, uint8_t marker, uint8_t status,
               const CaptureResult &result, Timestamp release,
               const Edges (&eyes)[2]);
} // namespace Visit
