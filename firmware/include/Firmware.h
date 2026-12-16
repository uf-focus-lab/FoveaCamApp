// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <Protocol/Protocol.h>

void setup();
void loop();

// The firmware service loop in pieces, so the host simulator runs the exact
// code the MCU runs: loop() = time update, tick(), serial receive into
// receive(), timing report.
namespace Firmware {
void tick();
// True while playback or a capture needs a bounded serial pass.
bool busy();
// Handles one decoded packet; returns true when the serial pass may keep
// draining (a passive query, or a visit run that needs every packet).
bool receive(Protocol::RawPacket &&packet);
} // namespace Firmware
