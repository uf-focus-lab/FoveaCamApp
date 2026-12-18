// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// In-process bench for the real firmware on the simulated clock: setup() and
// loop() passes, the tick timer and strobe interrupts dispatched at their due
// times, a socket for the serial link, and the DAC words decoded back into d
// per lane.

#pragma once

#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <string>
#include <vector>

#include <Protocol/Packet.h>
#include <Protocol/Protocol.h>

#include "../../firmware/include/Dac.h"

#define CHECK(COND)                                                            \
  do {                                                                         \
    if (!(COND)) {                                                             \
      std::fprintf(stderr, "%s:%d: CHECK failed: %s (t=%llu)\n", __FILE__,     \
                   __LINE__, #COND, (unsigned long long)Bench::now());         \
      std::exit(1);                                                            \
    }                                                                          \
  } while (0)

namespace Bench {

namespace L = Protocol::Limits;
using Protocol::RawPacket;
using Protocol::Status;

// One lane's paired DAC update, decoded from the bus.
struct Write {
  uint64_t at;
  uint8_t lane;
  Dac::Point d;
};

struct PinEdge {
  uint64_t at;
  unsigned pin;
  uint8_t level;
};

// A filter clock change: its frequency (Hz of FCLK) or its duty, 0 stopped;
// with the driver rail level and the d both DACs held then.
struct Clock {
  uint64_t at;
  bool frequency;
  float value;
  uint8_t rail;
  Dac::Point d[2];
};

struct Received {
  RawPacket packet;
  uint64_t at;
};

// Simulated main-loop cost per pass, on top of the serial bytes it reads.
extern uint32_t passNs;
extern std::vector<Write> writes;
extern std::vector<PinEdge> pins;
extern std::vector<Clock> clocks;
// Store medium program and erase calls; each one checks Safety::idle().
extern uint64_t mediumWrites;

void boot(uint64_t startUs = 1000);
uint64_t now();
// One loop() pass, then passNs of simulated time, then the host reads.
void pass();
void run(uint64_t us);
// While false the host neither reads nor leaves the firmware transmit room.
void hostReading(bool on);

// Wire. Sequence numbers are assigned in order and never 0.
uint16_t send(Protocol::Method method, Protocol::Property property,
              const void *payload, size_t size, bool silent = false);
void sendBytes(const std::vector<uint8_t> &bytes);
template <typename T>
uint16_t set(Protocol::Property property, const T &payload) {
  return send(Protocol::SET, property, &payload, sizeof payload);
}
uint16_t get(Protocol::Property property);
// Runs loop passes until the reply to `seq` arrives.
RawPacket await(uint16_t seq, uint64_t maxUs = 50'000);
// ACK -> Ok, REJ -> its status byte.
Status status(const RawPacket &reply);
// Drops every received packet not yet taken; returns how many.
size_t discard();
template <typename T> T as(const RawPacket &packet) {
  T out{};
  CHECK(packet.dataSize() == sizeof(T));
  std::memcpy(&out, packet.data(), sizeof(T));
  return out;
}
// SYN pushes of one property received so far, removed from the inbox.
std::vector<Received> pushes(Protocol::Property property);

Packet::State state();
// Waits out the ENABLE rate limit when it refuses.
Packet::EnableReply enable(bool on, Packet::Profile profile =
                                        Packet::Profile::Baseline);

using Segments = std::vector<Packet::Segment>;
RawPacket segments(uint8_t lane, uint32_t first, uint64_t tStart,
                   const Segments &items);
RawPacket triggers(uint32_t first, const std::vector<Packet::Trigger> &items);
RawPacket halt();

// A straight line from `from` to `to` over `duration` with the given end
// velocities (d/µs per axis), as one cubic.
Packet::Segment cubic(Dac::Point from, Dac::Point to, uint16_t duration,
                      float v0x = 0, float v0y = 0, float v1x = 0,
                      float v1y = 0);
Packet::Segment hold(Dac::Point at, uint16_t duration);

// The d a lane's DAC holds now.
Dac::Point output(uint8_t lane);
// Strobe script: exposure from +rise to +fall µs after each trigger rise.
void strobe(unsigned camera, uint32_t rise, uint32_t fall);
void strobeOff(unsigned camera);

} // namespace Bench
