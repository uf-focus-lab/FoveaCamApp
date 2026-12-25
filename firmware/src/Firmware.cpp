// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include <Arduino.h>
#include <IntervalTimer.h>
#include <initializer_list>

#include <Protocol/Packet.h>
#include <Protocol/Protocol.h>

#include "Binding.h"
#include "Board.h"
#include "Boot.h"
#include "Cadence.h"
#include "Capture.h"
#include "Firmware.h"
#include "Global.h"
#include "Guard.h"
#include "Irq.h"
#include "Motion.h"
#include "Platform.h"
#include "Safety.h"
#include "SerialService.h"
#include "Store.h"

namespace {

namespace L = Protocol::Limits;

IntervalTimer timer;

// The host's request for the bootloader.
constexpr uint32_t UPLOAD_BAUD = 134;

// Tick-owned.
constexpr uint32_t PHASE_WINDOW_TICKS = 20;
Cadence<L::TICK_US, L::TICK_TOLERANCE_US, PHASE_WINDOW_TICKS> cadence;
uint64_t lastSample = 0;

// Maxima since the last STATE read.
volatile uint32_t maxLoopGap = 0, tickJitter = 0, maxLateWrite = 0;
volatile uint32_t tickBusyCycles = 0, tickPlaybackCycles = 0;
uint64_t lastLoop = 0;
bool storeLoaded = false;
bool connected = false;
SerialService::FrameTimer frameTimer;
int lowestCount = 0;

void raise(volatile uint32_t &counter, uint64_t value) {
  const uint32_t v = value > UINT32_MAX ? UINT32_MAX : uint32_t(value);
  if (v > counter) counter = v;
}

uint32_t microseconds(uint32_t cycles) {
  const uint32_t per = Platform::cyclesPerUs();
  return (cycles + per - 1) / per;
}

void handle(const Protocol::RawPacket &packet);

void quiesce() { Board::enable.write(Board::DISABLE); }

} // namespace

void setup() {
  Boot::start(quiesce);
  // No Serial.begin(): it waits up to 2 s for a host to hold the port, and
  // USB serial runs without it.
  // No SPI.begin(): the MEMS DAC buses are bit-banged GPIO (MEMS.cpp), and
  // LPSPI4 would claim pins 11/12 (MOSI2/SCLK2) and 13 (a camera line).
  Board::init();
  Capture::init();
  Safety::boot();
  timer.priority(Board::TICK_PRIORITY);
  timer.begin(Firmware::tick, L::TICK_US);
}

void Firmware::tick() {
  const uint32_t entry = Platform::cycles();
  const auto arrival = cadence.next(Global::now());
  const uint64_t nominal = arrival.nominal;
  raise(tickJitter, arrival.lateness > arrival.early ? arrival.lateness
                                                     : arrival.early);
  const bool late = arrival.late && Safety::armed();
  if (late)
    Safety::fault(Packet::FaultKind::LateTick, Packet::NO_LANE, 0,
                  int32_t(arrival.lateness > INT32_MAX ? INT32_MAX
                                                       : arrival.lateness));
  if (Safety::armed()) {
    if (late) Motion::brake(nominal);
    Dac::Pair next;
    uint32_t seq[Packet::LANES];
    Motion::sample(nominal, next, seq);
    Capture::clamped(Guard::admit(next, uint32_t(nominal - lastSample), seq));
    const uint64_t delay = Global::now() - nominal;
    raise(maxLateWrite, delay);
    Capture::lateWrite(uint32_t(delay > UINT32_MAX ? UINT32_MAX : delay));
    Guard::advance();
  }
  const uint32_t playback = Platform::cycles() - entry;
  if (playback > tickPlaybackCycles) tickPlaybackCycles = playback;
  lastSample = nominal;
  const uint32_t busy = Platform::cycles() - entry;
  if (busy > tickBusyCycles) tickBusyCycles = busy;
}

void Firmware::receive(const Protocol::RawPacket &packet) { handle(packet); }

Packet::State Firmware::state(bool resetCounters) {
  Packet::State s{};
  const auto profile = Safety::profile();
  s.enabled = Safety::enabled();
  s.disarm = uint8_t(Safety::lastDisarm());
  s.safe_mode = Boot::safeMode();
  s.store_ignored = Store::ignored();
  s.watchdog_resets = Boot::watchdogResets();
  s.bias = Global::bias;
  s.now = Global::now();
  s.profile = uint8_t(profile.profile);
  s.grant = uint8_t(profile.grant);
  for (uint8_t lane = 0; lane < Packet::LANES; lane++)
    s.lanes[lane] = Motion::status(lane);
  s.triggers_free = Capture::free();
  s.tx_dropped = Firmware::txDropped();
  s.store_revision = Store::revision();
  s.manifest_digest = Store::digest();
  Irq::Guard masked;
  s.max_loop_gap_us = maxLoopGap;
  s.tick_jitter_us = tickJitter;
  s.max_late_write_us = maxLateWrite;
  s.max_tick_busy_us = microseconds(tickBusyCycles);
  s.max_tick_playback_us = microseconds(tickPlaybackCycles);
  s.max_trigger_busy_us = microseconds(Capture::busyCycles(resetCounters));
  s.filter_hz = Safety::filterHz();
  if (resetCounters)
    for (volatile uint32_t *counter : {&maxLoopGap, &tickJitter, &maxLateWrite,
                                       &tickBusyCycles, &tickPlaybackCycles})
      *counter = 0;
  for (uint8_t lane = 0; lane < Packet::LANES; lane++)
    s.envelope_peak[lane] = Guard::peak(lane, resetCounters);
  return s;
}

void loop() {
  Boot::feed();
  const uint64_t now = Global::now();
  if (lastLoop) raise(maxLoopGap, now - lastLoop);
  lastLoop = now;
  if (!storeLoaded) {
    storeLoaded = true;
    Store::load(Boot::watchdogResets() >= L::WATCHDOG_RESETS_SAFE);
  }
  if (Serial.baud() == UPLOAD_BAUD) Boot::handoff();
  const bool dtr = Serial.dtr();
  if (connected && !dtr) {
    Binding::disconnect();
    if (Boot::safeMode()) Boot::restart();
  }
  connected = dtr;
  struct {
    int read() { return Platform::readSerial(); }
  } port;
  const auto work = SerialService::receive(
      port, COBS::rx, [](const uint8_t *frame, size_t size) {
        Firmware::receive(Protocol::RawPacket(frame, size));
      });
  if (frameTimer.expire(COBS::rx, work, Global::now()))
    Safety::fault(Packet::FaultKind::FrameTimeout, Packet::NO_LANE, 0, 0);
  if (!work.bytes)
    if (const int count = Serial.available(); count < lowestCount) {
      lowestCount = count;
      Safety::fault(Packet::FaultKind::UsbCount, Packet::NO_LANE, 0, count);
    }
  Motion::service();
  const uint64_t after = Global::now();
  Capture::service(after);
  Safety::service(after);
}

namespace {

using Protocol::Status;

template <class P> void get(const Protocol::RawPacket &packet) {
  const auto seq = packet.header().sequence;
  if (packet.dataSize() != 0)
    return P::reject(seq, Status::Malformed, "GET takes no payload");
  P::GET(seq);
}

template <class P> void set(const Protocol::RawPacket &packet) {
  const auto seq = packet.header().sequence;
  if (!P::validate(packet))
    return P::reject(seq, Status::Malformed, "Invalid payload size");
  P::SET(seq, P::inflate(packet));
}

template <class P> void store(const Protocol::RawPacket &packet) {
  const auto seq = packet.header().sequence;
  if (!P::validate(packet))
    return P::reject(seq, Status::Malformed, "STORE needs an operation");
  if (Protocol::method(packet.header().header) == Protocol::GET)
    return P::GET(seq, P::inflate(packet));
  P::SET(seq, P::inflate(packet));
}

template <class P> void setEmpty(const Protocol::RawPacket &packet) {
  const auto seq = packet.header().sequence;
  if (!P::validate(packet))
    return P::reject(seq, Status::Malformed, "SET takes no payload");
  P::SET(seq);
}

#define CASE(METHOD, P, HANDLER)                                               \
  case Protocol::header(Protocol::METHOD, Packet::P::PROPERTY):                \
    return HANDLER<Packet::P::Prototype>(packet)

// Safe mode serves only these; ENABLE refuses to enable by itself.
bool safe(uint8_t header) {
  switch (header) {
  case Protocol::header(Protocol::GET, Protocol::VERSION):
  case Protocol::header(Protocol::GET, Protocol::STATE):
  case Protocol::header(Protocol::GET, Protocol::DIAG):
  case Protocol::header(Protocol::SET, Protocol::ENABLE):
  case Protocol::header(Protocol::SET, Protocol::LOG_LEVEL):
  case Protocol::header(Protocol::GET, Protocol::STORE):
  case Protocol::header(Protocol::SET, Protocol::STORE): return true;
  default: return false;
  }
}

void handle(const Protocol::RawPacket &packet) {
  if (packet.size() < sizeof(Protocol::Header)) return;
  const auto &header = packet.header();
  const uint8_t valid = packet.validate();
  if (valid != Protocol::INVALID && Boot::safeMode() && !safe(valid))
    return Protocol::reject(header.sequence, Protocol::property(valid),
                            Status::SafeMode, "Safe mode after a crash");
  switch (valid) {
    CASE(GET, Version, get);
    CASE(GET, State, get);
    CASE(SET, Enable, set);
    CASE(SET, Bias, set);
    CASE(SET, LogLevel, set);
    CASE(SET, Segments, set);
    CASE(SET, Repeat, set);
    CASE(SET, Triggers, set);
    CASE(SET, Halt, setEmpty);
    CASE(GET, Store, store);
    CASE(SET, Store, store);
    CASE(SET, Bind, set);
    CASE(GET, Diag, get);
    CASE(SET, Diag, set);
  case Protocol::INVALID:
    return Protocol::reject(header.sequence, Protocol::property(header.header),
                            Status::Malformed,
                            "Invalid packet checksum or header");
  default:
    return Protocol::reject(header.sequence, Protocol::property(header.header),
                            Status::Unknown, "Unknown packet type");
  }
}

} // namespace
