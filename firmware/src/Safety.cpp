// Copyright (c) 2026 Yuxuan Zhang. MIT license.
#include "Safety.h"

#include "Board.h"
#include "Capture.h"
#include "Dac.h"
#include "Global.h"
#include "MEMS.h"
#include "Trajectory.h"
#include "Visit.h"

namespace Safety {
namespace {
Packet::Command::Timestamp lastRequest = 0;
Reason reasonRecorded = Reason::NONE;
} // namespace

void disarm(Reason reason) {
  const bool active =
      Global::system_enabled || !Capture::idle() || Trajectory::running();
  TrajectoryTiming::freeze();
  // Mirrorcle power-down order: drop the rail, park the DAC and stop FCLK.
  // Do this before sending any cancellation replies on the serial link.
  Capture::dropTriggers();
  Board::enable.write(Board::DISABLE);
  if (Global::system_enabled) {
    delay(1);
    MEMS::disable();
    Board::fclk.noTone();
  }
  Global::system_enabled = false;
  if (active || reason != Reason::HOST) reasonRecorded = reason;
  Capture::cancelAll(REFUSE(Disabled, "System disabled"));
  Trajectory::clear();
  Dac::clear();

  if (reason != Reason::HOST) {
    auto packet = Packet::System::State::Create::SYN(0);
    Packet::System::State::deflate(state(), packet);
    Protocol::push(packet);
  }
}

void renew() { lastRequest = Global::time.now(); }

void tick() {
  if (Dac::refusedWrite()) return disarm(Reason::ENVELOPE);
  if ((Global::system_enabled || !Capture::idle()) &&
      Global::time.now() - lastRequest >= Protocol::Limits::LEASE_US)
    disarm(Reason::LEASE);
}

Packet::System::State state() {
  return {{},
          uint8_t(Global::system_enabled),
          uint8_t(Visit::reserved() ? Packet::System::VISIT : Dac::owner()),
          Visit::activeRun(),
          uint8_t(reasonRecorded)};
}

} // namespace Safety
