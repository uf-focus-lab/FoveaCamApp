// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include <Protocol/Packet.h>

#include "Boot.h"
#include "Global.h"
#include "Irq.h"
#include "Platform.h"
#include "Safety.h"

namespace COBS {

RX rx;
TX tx;

} // namespace COBS

namespace Global {

namespace {
uint64_t tokensAt = 0;
uint32_t tokens = LOG_BURST;
} // namespace

uint64_t now() {
  Irq::Guard masked;
  return Platform::microseconds();
}

Packet::LogLevel::Level log_level = Packet::LogLevel::INFO;

uint16_t bias = Protocol::Limits::NEUTRAL_BIAS;

void log(const char *text, size_t size) {
  const uint64_t t = now();
  const uint64_t refill = (t - tokensAt) * LOG_PER_SECOND / 1'000'000;
  if (refill > 0) {
    tokens = refill + tokens > LOG_BURST ? LOG_BURST : uint32_t(refill) + tokens;
    tokensAt = t;
  }
  if (tokens == 0) {
    Safety::fault(Packet::FaultKind::LogDropped, Packet::NO_LANE, 0, 0, t);
    return;
  }
  --tokens;
  auto packet = Packet::Log::create(text, size);
  Protocol::push(packet);
}

} // namespace Global

char log_buffer[COBS::MaxPacketSize];

void crash(const char *err) {
  Safety::crash();
  Global::log(err, std::strlen(err));
  delayMicroseconds(1000);
  Boot::restartSafe();
}
