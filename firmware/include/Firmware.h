// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <Protocol/Packet.h>
#include <Protocol/Protocol.h>

void setup();
void loop();

namespace Firmware {

// Spin-waits for trigger edges end this long before the next tick is due.
constexpr uint32_t TRIGGER_SPIN_MARGIN_US = 5;

// The playback tick, run by the tick timer every Limits::TICK_US at
// Board::TICK_PRIORITY: evaluates both lanes at the tick's nominal time,
// passes them through Guard::admit and fires the triggers due before the
// next tick.
void tick();
// Handles one decoded packet.
void receive(const Protocol::RawPacket &packet);
// STATE, optionally resetting the loop and tick maxima it reports.
Packet::State state(bool resetCounters);
// Replies and pushes dropped since boot for want of transmit room.
uint32_t txDropped();

} // namespace Firmware
