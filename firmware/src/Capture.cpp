// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include <Arduino.h>

#include <atomic>
#include <type_traits>

#include "Board.h"
#include "Capture.h"
#include "Dac.h"
#include "Boot.h"
#include "Global.h"
#include "Irq.h"
#include "Platform.h"

namespace Capture {

namespace {

namespace L = Protocol::Limits;
using Packet::CAM_C;
using Packet::CAM_L;
using Packet::CAM_R;
using Protocol::Status;

static_assert(Board::CAMERA_COUNT == 3, "Board::camera must list C, L, R");
static_assert(CAM_C == (1u << 0) && CAM_L == (1u << 1) && CAM_R == (1u << 2),
              "Board::camera index must equal the CameraMask bit position");
static_assert(Board::STROBE_ACTIVE_LEVEL == HIGH ||
                  Board::STROBE_ACTIVE_LEVEL == LOW,
              "STROBE_ACTIVE_LEVEL must be HIGH or LOW");

// Strobe and opto pins read camera outputs and must never be driven.
template <typename P> struct PinMode;
template <unsigned M, unsigned V> struct PinMode<Board::Pin<M, V>> {
  static constexpr unsigned value = M;
};
template <typename P> constexpr bool isOutputPin() {
  using Mode = PinMode<typename std::remove_cv<P>::type>;
  return Mode::value == OUTPUT || Mode::value == OUTPUT_OPENDRAIN;
}
static_assert(isOutputPin<decltype(Board::CameraPinout::trigger)>(),
              "camera trigger (Line3) must be an output");
static_assert(!isOutputPin<decltype(Board::CameraPinout::strobe)>(),
              "camera strobe (Line2 open-drain input) must never be an output");
static_assert(!isOutputPin<decltype(Board::CameraPinout::opto_trigger)>(),
              "unused opto trigger (Line0) must stay undriven");
static_assert(!isOutputPin<decltype(Board::CameraPinout::opto_strobe)>(),
              "unused opto strobe (Line1) must stay undriven");

constexpr uint8_t CAMERAS = CAM_C | CAM_L | CAM_R;
constexpr uint32_t QUEUE = L::TRIGGER_QUEUE;
// Triggers in flight or awaiting their report.
constexpr unsigned RECORDS = 16;
// Edges handled per alarm, a bound on its work.
constexpr unsigned EDGES_PER_ALARM = 16;
// The alarm may fire this early; an edge due this close is waited for.
constexpr uint64_t SPIN_US = 2;
// A trigger that found no free record is retried after this.
constexpr uint64_t RETRY_US = L::TICK_US;

// Line low, waiting for strobes; Failed never fired and carries its status.
enum class Stage : uint8_t { Free, Open, Closed, Failed };

struct Record {
  volatile Stage stage = Stage::Free;
  uint32_t id = 0, frame = 0;
  uint8_t cameras = 0;
  Status status = Status::Ok;
  uint64_t releaseAt = 0, deadline = 0;
  uint64_t triggered = 0, released = 0;
  volatile uint8_t risen = 0, fallen = 0;
  uint64_t rise[Board::CAMERA_COUNT]{}, fall[Board::CAMERA_COUNT]{};
  Dac::Written atRise[Packet::LANES]{}, atFall[Packet::LANES]{};
  volatile uint16_t maxLate = 0;
  volatile uint8_t clamped = 0;
};

Packet::Trigger queue[QUEUE];
volatile uint32_t queueTail = 0;
volatile uint32_t queueNext = 0;
volatile uint8_t suspended = 0;
uint32_t frames = 0;
Record records[RECORDS];
bool timed = false;
volatile uint32_t alarmBusy = 0;

bool supported(uint8_t cameras) {
  return cameras != 0 && (cameras & ~CAMERAS) == 0;
}

// Board::camera 1 and 2 are the eyes of lanes L and R.
int eyeOf(unsigned camera) { return camera == 1 ? 0 : camera == 2 ? 1 : -1; }

bool strobeAsserted(unsigned pin) {
  return (digitalReadFast(pin) ? HIGH : LOW) == Board::STROBE_ACTIVE_LEVEL;
}

void writeTrigger(uint8_t cameras, uint8_t level) {
  for (unsigned i = 0; i < Board::CAMERA_COUNT; i++)
    if (cameras & (1u << i)) Board::camera[i].trigger.write(level);
}

// Every field of the record is stored before its new stage is visible.
void enter(Record &r, Stage stage) {
  std::atomic_signal_fence(std::memory_order_seq_cst);
  r.stage = stage;
}

bool inFlight(const Record &r) {
  return r.stage == Stage::Open || r.stage == Stage::Closed;
}

template <unsigned I> void onStrobe() {
  constexpr uint8_t bit = 1u << I;
  const bool asserted = strobeAsserted(Board::camera[I].strobe.number);
  const uint64_t now = Global::now();
  Record *target = nullptr;
  for (Record &r : records) {
    if (!inFlight(r) || !(r.cameras & bit)) continue;
    const bool candidate = asserted ? !(r.risen & bit)
                                    : (r.risen & bit) && !(r.fallen & bit);
    if (candidate && (!target || r.id < target->id)) target = &r;
  }
  if (!target) return;
  const int eye = eyeOf(I);
  if (asserted) {
    target->rise[I] = now;
    if (eye >= 0) target->atRise[eye] = Dac::written(uint8_t(eye));
    target->risen |= bit;
  } else {
    target->fall[I] = now;
    if (eye >= 0) target->atFall[eye] = Dac::written(uint8_t(eye));
    target->fallen |= bit;
  }
}

Record *freeRecord() {
  for (Record &r : records)
    if (r.stage == Stage::Free) return &r;
  return nullptr;
}

void spinUntil(uint64_t t) {
  while (Global::now() < t) delayNanoseconds(100);
}

// Returns false when no record is free; the trigger stays queued.
bool open(uint64_t now) {
  Record *r = freeRecord();
  if (!r) return false;
  const uint32_t id = queueNext;
  const Packet::Trigger trigger = queue[id % QUEUE];
  r->id = id;
  r->frame = 0;
  r->cameras = trigger.cameras;
  r->releaseAt = trigger.t_open + trigger.pulse_us;
  r->triggered = r->released = 0;
  r->risen = r->fallen = 0;
  r->maxLate = 0;
  r->clamped = 0;
  for (auto &t : r->rise) t = 0;
  for (auto &t : r->fall) t = 0;
  for (auto &w : r->atRise) w = {};
  for (auto &w : r->atFall) w = {};
  queueNext = id + 1;
  if (now > trigger.t_open + L::TRIGGER_TOLERANCE_US) {
    r->status = Status::Late;
    enter(*r, Stage::Failed);
  } else if (trigger.cameras & suspended) {
    r->status = Status::Cancelled;
    enter(*r, Stage::Failed);
  } else {
    r->status = Status::Ok;
    r->frame = ++frames;
    r->triggered = now;
    r->deadline = now + trigger.pulse_us + L::STROBE_MARGIN_US;
    enter(*r, Stage::Open);
    writeTrigger(trigger.cameras, HIGH);
  }
  return true;
}

void close(Record &r, uint64_t now) {
  writeTrigger(r.cameras, LOW);
  r.released = now;
  enter(r, Stage::Closed);
}

Packet::EyeStrobe eye(const Record &r, unsigned camera) {
  const int lane = eyeOf(camera);
  Packet::EyeStrobe out{};
  if (!(r.cameras & (1u << camera))) return out;
  out.strobe_rise = r.rise[camera];
  out.strobe_fall = r.fall[camera];
  out.seq_at_rise = r.atRise[lane].seq;
  out.seq_at_fall = r.atFall[lane].seq;
  out.x_rise = r.atRise[lane].d.x;
  out.y_rise = r.atRise[lane].d.y;
  out.x_fall = r.atFall[lane].d.x;
  out.y_fall = r.atFall[lane].d.y;
  return out;
}

void report(uint32_t id, uint8_t cameras, Status status) {
  Packet::Exposure out{};
  out.id = id;
  out.cameras = cameras;
  out.status = uint8_t(status);
  auto packet = Packet::Exposure::Create::SYN(0);
  Packet::Exposure::deflate(out, packet);
  Protocol::push(packet);
}

void report(Record &record, Status status) {
  Record r;
  {
    Irq::Guard masked;
    r.id = record.id;
    r.frame = record.frame;
    r.cameras = record.cameras;
    r.triggered = record.triggered;
    r.released = record.released;
    r.maxLate = record.maxLate;
    r.clamped = record.clamped;
    for (unsigned i = 0; i < Board::CAMERA_COUNT; i++) {
      r.rise[i] = record.rise[i];
      r.fall[i] = record.fall[i];
    }
    for (unsigned i = 0; i < Packet::LANES; i++) {
      r.atRise[i] = record.atRise[i];
      r.atFall[i] = record.atFall[i];
    }
  }
  Packet::Exposure out{};
  out.id = r.id;
  out.frame_id = r.frame;
  out.cameras = r.cameras;
  out.status = uint8_t(status);
  out.t_trigger = r.triggered;
  out.t_release = r.released;
  out.eyes[0] = eye(r, 1);
  out.eyes[1] = eye(r, 2);
  out.max_late_write_us = r.maxLate;
  out.clamped = r.clamped;
  auto packet = Packet::Exposure::Create::SYN(0);
  Packet::Exposure::deflate(out, packet);
  Protocol::push(packet);
  enter(record, Stage::Free);
}

// The next edge: the earliest release of a trigger in flight, or the open
// of the queue head; UINT64_MAX when none. `closing` is the record to release.
uint64_t nextEdge(Record *&closing) {
  uint64_t due = UINT64_MAX;
  closing = nullptr;
  for (Record &r : records)
    if (r.stage == Stage::Open && r.releaseAt < due) {
      due = r.releaseAt;
      closing = &r;
    }
  if (queueNext != queueTail) {
    const uint64_t open = queue[queueNext % QUEUE].t_open;
    if (open < due) {
      due = open;
      closing = nullptr;
    }
  }
  return due;
}

// Interrupts masked or in the alarm.
void arm(uint64_t now) {
  Record *closing;
  const uint64_t due = nextEdge(closing);
  if (due == UINT64_MAX)
    Platform::alarmCancel();
  else
    Platform::alarmAt(due, now);
}

void onAlarm() {
  const uint32_t entry = Platform::cycles();
  uint64_t now = Global::now();
  for (unsigned k = 0; k < EDGES_PER_ALARM; k++) {
    Record *closing;
    const uint64_t due = nextEdge(closing);
    if (due > now + SPIN_US) break;
    if (due > now) {
      spinUntil(due);
      now = Global::now();
    }
    if (closing) {
      close(*closing, now);
    } else if (!open(now)) {
      Platform::alarmAt(now + RETRY_US, now);
      now = UINT64_MAX;
      break;
    }
  }
  if (now != UINT64_MAX) arm(now);
  const uint32_t busy = Platform::cycles() - entry;
  if (busy > alarmBusy) alarmBusy = busy;
}

} // namespace

void init() {
  attachInterrupt(Board::camera[0].strobe.number, onStrobe<0>, CHANGE);
  attachInterrupt(Board::camera[1].strobe.number, onStrobe<1>, CHANGE);
  attachInterrupt(Board::camera[2].strobe.number, onStrobe<2>, CHANGE);
  NVIC_SET_PRIORITY(IRQ_GPIO6789, Board::STROBE_PRIORITY);
  const uint32_t rate = Platform::alarmStart(onAlarm, Board::TRIGGER_PRIORITY);
  timed = rate != 0;
  Boot::reportAlarm(rate);
}

FLASHMEM Outcome enqueue(const Packet::TriggersHeader &header,
                         const uint8_t *items, uint64_t now) {
  (void)now;
  if (!timed) return REFUSE(Busy, "Trigger timer is not running");
  const uint32_t first = header.first_id;
  const uint32_t next = queueNext, tail = queueTail;
  if (first > tail) return REFUSE(Gap, "first_id is beyond tail_id");
  if (header.count == 0) {
    Irq::Guard masked;
    queueTail = first > queueNext ? first : queueNext;
    arm(Global::now());
    return nullptr;
  }
  if (first < next) return REFUSE(Late, "Trigger already fired");
  if (first + header.count - next > QUEUE)
    return REFUSE(Full, "Trigger queue is full");

  uint64_t busy[Board::CAMERA_COUNT]{};
  uint64_t lastOpen = 0;
  auto occupy = [&](const Packet::Trigger &t, uint64_t until) {
    for (unsigned c = 0; c < Board::CAMERA_COUNT; c++)
      if ((t.cameras & (1u << c)) && until > busy[c]) busy[c] = until;
  };
  for (uint32_t id = next; id != first; id++) {
    const Packet::Trigger &t = queue[id % QUEUE];
    occupy(t, t.t_open + t.pulse_us);
    if (t.t_open > lastOpen) lastOpen = t.t_open;
  }
  for (const Record &r : records)
    if (r.stage == Stage::Open)
      for (unsigned c = 0; c < Board::CAMERA_COUNT; c++)
        if ((r.cameras & (1u << c)) && r.releaseAt > busy[c])
          busy[c] = r.releaseAt;

  Packet::Trigger triggers[Packet::Triggers::MAX_ITEMS];
  for (uint8_t i = 0; i < header.count; i++) {
    Packet::Trigger &t = triggers[i];
    std::memcpy(&t, items + i * sizeof(Packet::Trigger), sizeof(t));
    if (!supported(t.cameras)) return REFUSE(Malformed, "Invalid camera mask");
    if (t.pulse_us == 0) return REFUSE(Malformed, "Zero trigger pulse");
    if (t.t_open <= lastOpen)
      return REFUSE(Malformed, "Open times do not increase");
    for (unsigned c = 0; c < Board::CAMERA_COUNT; c++)
      if ((t.cameras & (1u << c)) && t.t_open < busy[c])
        return REFUSE(Overlap, "Trigger overlaps on a shared camera");
    occupy(t, t.t_open + t.pulse_us);
    lastOpen = t.t_open;
  }

  Irq::Guard masked;
  if (queueNext > first) return REFUSE(Late, "Trigger already fired");
  for (uint8_t i = 0; i < header.count; i++)
    queue[(first + i) % QUEUE] = triggers[i];
  queueTail = first + header.count;
  arm(Global::now());
  return nullptr;
}

uint32_t tail() { return queueTail; }

uint16_t free() { return uint16_t(QUEUE - (queueTail - queueNext)); }

bool pending() {
  if (queueNext != queueTail) return true;
  for (const Record &r : records)
    if (r.stage == Stage::Open || r.stage == Stage::Closed) return true;
  return false;
}

void cancelQueued(Status status) {
  uint32_t from, to;
  {
    Irq::Guard masked;
    from = queueNext;
    to = queueTail;
    queueTail = from;
    arm(Global::now());
  }
  for (uint32_t id = from; id != to; id++)
    report(id, queue[id % QUEUE].cameras, status);
}

void release(Status status) {
  {
    Irq::Guard masked;
    writeTrigger(CAMERAS, LOW);
    const uint64_t now = Global::now();
    for (Record &r : records) {
      if (r.stage == Stage::Open) r.released = now;
      if (!inFlight(r)) continue;
      r.status = status;
      r.stage = Stage::Failed;
    }
    arm(now);
  }
}

void resume(uint8_t cameras) {
  Irq::Guard masked;
  suspended = suspended & ~cameras;
}

void service(uint64_t now) {
  for (Record &r : records) {
    const Stage stage = r.stage;
    if (stage == Stage::Failed) {
      report(r, r.status);
      continue;
    }
    if (stage != Stage::Closed) continue;
    const uint8_t cameras = r.cameras;
    if ((r.risen & cameras) == cameras && (r.fallen & cameras) == cameras)
      report(r, Status::Ok);
    else if (now >= r.deadline)
      report(r, Status::Timeout);
  }
}

uint32_t busyCycles(bool reset) {
  Irq::Guard masked;
  const uint32_t v = alarmBusy;
  if (reset) alarmBusy = 0;
  return v;
}

void suspend(uint8_t cameras) { suspended = suspended | cameras; }

void lateWrite(uint32_t us) {
  const uint16_t late = us > UINT16_MAX ? UINT16_MAX : uint16_t(us);
  for (Record &r : records)
    if (inFlight(r) && late > r.maxLate) r.maxLate = late;
}

void clamped(uint8_t lanes) {
  for (uint8_t lane = 0; lane < Packet::LANES; lane++) {
    if (!(lanes & (1u << lane))) continue;
    const uint8_t bit = lane == Packet::LANE_L ? Packet::CAM_L : Packet::CAM_R;
    for (Record &r : records)
      if (inFlight(r) && (r.risen & bit) && !(r.fallen & bit))
        r.clamped = r.clamped | bit;
  }
}

} // namespace Capture
