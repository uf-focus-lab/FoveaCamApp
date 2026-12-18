// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include <Protocol/Packet.h>

#include "Global.h"
#include "Irq.h"
#include "Safety.h"

namespace COBS {

RX rx;
TX tx;

} // namespace COBS

namespace Global {

namespace {
Time<micros, uint64_t> clock;
} // namespace

uint64_t now() {
  Irq::Guard masked;
  return clock.now();
}

Packet::LogLevel::Level log_level = Packet::LogLevel::INFO;

uint16_t bias = Protocol::Limits::NEUTRAL_BIAS;

} // namespace Global

char log_buffer[COBS::MaxPacketSize];

// Unrecoverable: cut the driver rail and the trigger lines at once, then
// repeat the message. No LED: pin 13 is a camera line on the V0.1 board.
void crash(std::string err) {
  Safety::crash();
  while (true) {
    Serial.println(err.c_str());
    delay(1000);
  }
}
