// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include "Safety.h"

#include "Board.h"
#include "Boot.h"
#include "Capture.h"
#include "Dac.h"
#include "Firmware.h"
#include "Global.h"
#include "Irq.h"
#include "MEMS.h"
#include "Motion.h"
#include "Throttle.h"

namespace Safety {

namespace {

namespace L = Protocol::Limits;
using Protocol::Status;

enum class Power : uint8_t { Off, Starting, On, Braking, Parking };

volatile Power power = Power::Off;
uint64_t since = 0;
Guard::Decision decision = Guard::decide(Packet::Profile::Baseline);
uint16_t filter = 0;
Reason recorded = Reason::None;
Throttle enabling;
Reason disarming = Reason::None;
Protocol::Sequence replySeq = 0;
uint64_t lastRequest = 0;
volatile Reason requested = Reason::None;

struct FaultSlot {
  uint16_t count = 0;
  uint64_t at = 0;
  uint32_t seq = 0;
  int32_t value = 0;
  uint64_t pushed = 0;
};
constexpr unsigned FAULT_KINDS = Packet::FAULT_KINDS;
constexpr unsigned FAULT_LANES = Packet::LANES + 1;
FaultSlot faults[FAULT_KINDS][FAULT_LANES];

void replyEnable(Protocol::Sequence seq) {
  if (seq == 0) return;
  auto packet = Packet::Enable::Create::ACK(seq);
  packet.setPayload(Packet::EnableReply{uint8_t(enabled()),
                                        uint8_t(decision.profile),
                                        uint8_t(decision.grant)});
  Protocol::send(packet);
}

void setFilter(uint16_t hz) {
  Board::fclk.freq(hz);
  filter = hz;
}

// The clock and the reported profile back at the baseline.
void baseline() {
  Board::fclk.noTone();
  setFilter(L::BASELINE_FILTER_HZ);
  decision = Guard::decide(Packet::Profile::Baseline);
}

void pushState() {
  auto packet = Packet::State::Create::SYN(0);
  Packet::State::deflate(Firmware::state(false), packet);
  Protocol::push(packet);
}

void off() {
  power = Power::Off;
  enabling.mark(Global::now());
  const Reason reason = disarming;
  disarming = Reason::None;
  if (reason != Reason::Host && reason != Reason::None) pushState();
  const auto seq = replySeq;
  replySeq = 0;
  replyEnable(seq);
}

void park() {
  MEMS::disable();
  baseline();
  Dac::reset();
  Motion::reset();
  off();
}

void dropRail(uint64_t now) {
  power = Power::Parking;
  Capture::release(Status::Disabled);
  Board::enable.write(Board::DISABLE);
  since = now;
}

void pushFaults(uint64_t now) {
  for (unsigned kind = 0; kind < FAULT_KINDS; kind++)
    for (unsigned lane = 0; lane < FAULT_LANES; lane++) {
      FaultSlot &slot = faults[kind][lane];
      Packet::Fault out{};
      if (!slot.count || !Protocol::room(sizeof out)) continue;
      {
        Irq::Guard masked;
        if (!slot.count) continue;
        if (slot.pushed && now - slot.pushed < FAULT_PUSH_INTERVAL_US)
          continue;
        out = {{},
               uint8_t(kind),
               uint8_t(lane < Packet::LANES ? lane : Packet::NO_LANE),
               slot.count,
               slot.at,
               slot.seq,
               slot.value};
        slot.count = 0;
        slot.pushed = now;
      }
      auto packet = Packet::Fault::Create::SYN(0);
      Packet::Fault::deflate(out, packet);
      Protocol::push(packet);
    }
}

} // namespace

bool armed() {
  const Power p = power;
  return p == Power::On || p == Power::Braking;
}

bool enabled() { return armed(); }

bool settled() {
  const Power p = power;
  return p == Power::Off || p == Power::On;
}

bool idle() { return power == Power::Off && !Capture::pending(); }

Guard::Decision profile() { return decision; }

uint16_t filterHz() { return filter; }

Reason lastDisarm() { return recorded; }

void enable(Protocol::Sequence seq, const Packet::Enable &request) {
  if (request.enable > 1 || request.profile > uint8_t(Packet::Profile::Lifted))
    return Packet::Enable::reject(seq, Status::Malformed,
                                  "Invalid enable request");
  if (!settled())
    return Packet::Enable::reject(seq, Status::Busy,
                                  "Power sequence in progress");
  if (!request.enable) {
    if (power == Power::Off) {
      if (Capture::pending()) disarm(Reason::Host);
      return replyEnable(seq);
    }
    return disarm(Reason::Host, seq);
  }
  if (power == Power::On) return replyEnable(seq);
  if (Boot::safeMode())
    return Packet::Enable::reject(seq, Status::SafeMode,
                                  "Safe mode after a crash; reconnect");
  if (!enabling.allow(Global::now(), L::ENABLE_INTERVAL_US))
    return Packet::Enable::reject(seq, Status::Throttled,
                                  "ENABLE repeated too soon");
  renew();
  decision = Guard::decide(Packet::Profile(request.profile));
  MEMS::enable();
  Dac::reset();
  setFilter(Guard::filterHz());
  Board::fclk.tone();
  replySeq = seq;
  since = Global::now();
  power = Power::Starting;
}

void disarm(Reason reason, Protocol::Sequence reply) {
  if (power != Power::Off || Capture::pending() || reason != Reason::Host)
    recorded = reason;
  if (reply) replySeq = reply;
  if (disarming == Reason::None) disarming = reason;
  Capture::cancelQueued(Status::Disabled);
  switch (power) {
  case Power::Off:
    Capture::release(Status::Disabled);
    return off();
  case Power::Starting:
    return dropRail(Global::now());
  case Power::On:
    Motion::halt();
    since = Global::now();
    power = Power::Braking;
    return;
  case Power::Braking:
  case Power::Parking:
    return;
  }
}

void boot() {
  setFilter(L::BASELINE_FILTER_HZ);
  if (Boot::safeMode())
    recorded = Reason::Crash;
  else if (Boot::fromWatchdog())
    recorded = Reason::Watchdog;
}

void crash() {
  power = Power::Off;
  recorded = Reason::Crash;
  Capture::release(Status::Disabled);
  Board::enable.write(Board::DISABLE);
  delay(1);
  MEMS::disable();
  baseline();
}

void renew() { lastRequest = Global::now(); }

void fault(Packet::FaultKind kind, uint8_t lane, uint32_t seq, int32_t value,
           uint64_t at) {
  const unsigned k = unsigned(kind) < FAULT_KINDS ? unsigned(kind) : 0;
  FaultSlot &slot = faults[k][lane < Packet::LANES ? lane : Packet::LANES];
  Irq::Guard masked;
  if (slot.count == 0) {
    slot.at = at ? at : Global::now();
    slot.seq = seq;
  }
  if (slot.count == 0 || kind == Packet::FaultKind::TxDropped ||
      (kind == Packet::FaultKind::Clamp && value > slot.value))
    slot.value = value;
  if (slot.count < UINT16_MAX) slot.count++;
}

void request(Reason reason) { requested = reason; }

void service(uint64_t now) {
  const Reason pending = requested;
  if (pending != Reason::None) {
    requested = Reason::None;
    disarm(pending);
  }
  const bool leased = power != Power::Off || Capture::pending();
  if (leased && disarming == Reason::None &&
      now - lastRequest >= L::LEASE_US)
    disarm(Reason::Lease);
  switch (power) {
  case Power::Starting:
    if (now - since < POWER_SETTLE_US) break;
    Motion::reset();
    Guard::arm(decision);
    Board::enable.write(Board::ENABLE);
    power = Power::On;
    {
      const auto seq = replySeq;
      replySeq = 0;
      replyEnable(seq);
    }
    break;
  case Power::Braking:
    if (Motion::atRest() || now - since >= BRAKE_TIMEOUT_US) dropRail(now);
    break;
  case Power::Parking:
    if (now - since >= POWER_SETTLE_US) park();
    break;
  default: break;
  }
  pushFaults(now);
}

} // namespace Safety
