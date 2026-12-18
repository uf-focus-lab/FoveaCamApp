// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include <Arduino.h>

#include <type_traits>

#include "Board.h"
#include "Capture.h"
#include "Dac.h"
#include "Global.h"
#include "Trajectory.h"
#include "Visit.h"

namespace Capture {

using Packet::Command::CAM_C;
using Packet::Command::CAM_L;
using Packet::Command::CAM_R;
using Packet::Command::CaptureResult;
using Packet::Command::MirrorPosition;
using Packet::Command::Timestamp;
using Packet::Command::TrajectoryFrame;
using Protocol::Limits::STROBE_MARGIN_US;

// Board::camera[i] is the camera of CameraMask bit (1 << i).
static_assert(Board::CAMERA_COUNT == 3, "Board::camera must list C, L, R");
static_assert(CAM_C == (1u << 0) && CAM_L == (1u << 1) && CAM_R == (1u << 2),
              "Board::camera index must equal the CameraMask bit position");
static constexpr uint8_t SUPPORTED_CAMERAS = CAM_C | CAM_L | CAM_R;
// Allow FIFO service and pose settling a finite time from admission.
static constexpr Timestamp CAPTURE_START_MARGIN_US = 100'000;
static_assert(Board::STROBE_ACTIVE_LEVEL == HIGH ||
                  Board::STROBE_ACTIVE_LEVEL == LOW,
              "STROBE_ACTIVE_LEVEL must be HIGH or LOW");

// Strobe and opto pins read camera outputs and must never be driven.
namespace detail {
template <typename P> struct PinMode;
template <unsigned M, unsigned V> struct PinMode<Board::Pin<M, V>> {
  static constexpr unsigned value = M;
};
template <typename P> constexpr bool isOutputPin() {
  using Mode = PinMode<typename std::remove_cv<P>::type>;
  return Mode::value == OUTPUT || Mode::value == OUTPUT_OPENDRAIN;
}
} // namespace detail
static_assert(detail::isOutputPin<decltype(Board::CameraPinout::trigger)>(),
              "camera trigger (Line3) must be an output");
static_assert(!detail::isOutputPin<decltype(Board::CameraPinout::strobe)>(),
              "camera strobe (Line2 open-drain input) must never be an output");
static_assert(
    !detail::isOutputPin<decltype(Board::CameraPinout::opto_trigger)>(),
    "unused opto trigger (Line0) must stay undriven");
static_assert(
    !detail::isOutputPin<decltype(Board::CameraPinout::opto_strobe)>(),
    "unused opto strobe (Line1) must stay undriven");

static inline bool strobeAsserted(unsigned pin) {
  return (digitalReadFast(pin) ? HIGH : LOW) == Board::STROBE_ACTIVE_LEVEL;
}

struct Request {
  Origin origin;
  Protocol::Sequence seq;
  uint8_t cameras;
  Microseconds pulse;
  Microseconds settle;
  uint32_t frameId;
  Marker marker;
  Timestamp triggerDeadline;
};

// 1-based capture counter shared by every origin.
static uint32_t frameCounter = 0;

static MirrorPosition average(const MirrorPosition &a,
                              const MirrorPosition &b) {
  MirrorPosition out;
  for (uint8_t i = 0; i < 4; i++)
    out.ch[i] = static_cast<uint16_t>((uint32_t(a.ch[i]) + b.ch[i] + 1) / 2);
  return out;
}

template <typename T, uint8_t N> struct Ring {
  T items[N];
  uint8_t head = 0;
  uint8_t count = 0;
  bool full() const { return count >= N; }
  bool empty() const { return count == 0; }
  uint8_t size() const { return count; }
  void push(const T &value) { items[(head + count++) % N] = value; }
  T pop() {
    T value = items[head];
    head = (head + 1) % N;
    count--;
    return value;
  }
};

static Ring<Request, Protocol::Limits::CAPTURE_QUEUE> queue;

// ISR-written fields are volatile flags or are read only after the main loop
// observes the volatile flag that the ISR stores last.
struct State {
  volatile bool busy = false;
  volatile bool awaitingTrigger = false;
  Request active;
  Timestamp triggerStart = 0;
  bool triggerDropped = false;
  Timestamp release = 0;
  // Raw micros() edges per camera; Global::time is not ISR-safe.
  volatile uint32_t rise[Board::CAMERA_COUNT]{}, fall[Board::CAMERA_COUNT]{};
  volatile uint8_t risenMask = 0, fallenMask = 0, assertedMask = 0;
  volatile bool exposureLatched = false;
  volatile uint32_t exposureRaw = 0;
  bool exposureTranslated = false;
  Timestamp exposureTime = 0;
  MirrorPosition startLeft, startRight;
  MirrorPosition finishLeft, finishRight;
  bool finishValid = false;
};
// The host request plus up to three disjoint marker captures.
static State states[4];
static State &hostState = states[0];

static void writeTrigger(uint8_t cameras, uint8_t level) {
  for (unsigned i = 0; i < Board::CAMERA_COUNT; i++)
    if (cameras & (1u << i)) Board::camera[i].trigger.write(level);
}

static inline void onStrobeEdge(State &state, unsigned camera) {
  const uint8_t bit = 1u << camera;
  if (!state.busy || state.awaitingTrigger || !(state.active.cameras & bit))
    return;
  if (strobeAsserted(Board::camera[camera].strobe.number)) {
    const uint32_t at = micros();
    if (!(state.risenMask & bit)) state.rise[camera] = at;
    state.assertedMask |= bit;
    state.risenMask |= bit;
    if (!state.exposureLatched) {
      state.exposureRaw = at;
      Dac::committed(state.startLeft, state.startRight);
      state.exposureLatched = true;
    }
  } else {
    if (state.risenMask & bit) {
      Dac::committed(state.finishLeft, state.finishRight);
      state.finishValid = true;
      state.fall[camera] = micros();
      state.fallenMask |= bit;
    }
    state.assertedMask &= ~bit;
  }
}

template <unsigned I> static void onStrobe() {
  for (auto &state : states) onStrobeEdge(state, I);
}

static CaptureResult result(const State &state) {
  CaptureResult out{};
  out.frame_id = state.active.frameId;
  out.t_trigger = state.triggerStart;
  out.t_exposure = state.exposureTranslated ? state.exposureTime : 0;
  if (state.exposureLatched) {
    out.left = state.finishValid ? average(state.startLeft, state.finishLeft)
                                 : state.startLeft;
    out.right = state.finishValid ? average(state.startRight, state.finishRight)
                                  : state.startRight;
  }
  return out;
}

static void dropTrigger(State &state) {
  if (state.triggerDropped || state.awaitingTrigger) return;
  state.release = Global::time.now();
  writeTrigger(state.active.cameras, LOW);
  state.triggerDropped = true;
}

static Outcome triggerTimeout() {
  return REFUSE(Timeout, "Capture timed out waiting to trigger");
}

static void reject(const Request &request, Outcome failure) {
  Protocol::reject(request.seq, Protocol::CMD_CAPTURE, failure->code,
                   failure->text);
}

// A strobe still asserted at timeout means the line never returned to idle:
// wrong polarity, or Line2 not configured as ExposureActive.
static Outcome strobeTimeout(uint8_t cameras) {
  for (unsigned i = 0; i < Board::CAMERA_COUNT; i++)
    if ((cameras & (1u << i)) && strobeAsserted(Board::camera[i].strobe.number))
      return REFUSE(Timeout, "Strobe stuck at the active level "
                             "(check Line2 ExposureActive and LineInverter)");
  return REFUSE(Timeout, "Strobe timeout");
}

static void finish(State &state, Outcome failure, bool cancelled = false) {
  dropTrigger(state);
  noInterrupts();
  state.busy = false;
  state.awaitingTrigger = false;
  interrupts();
  const auto &request = state.active;
  const CaptureResult out = result(state);
  switch (request.origin) {
  case Origin::HOST: {
    if (failure) return reject(request, failure);
    auto packet = Packet::Command::Capture::Create::FIN(request.seq);
    packet.setData(&out, sizeof(out));
    return Protocol::send(packet);
  }
  case Origin::PERIODIC: {
    const uint8_t status = !failure    ? TrajectoryFrame::OK
                           : cancelled ? TrajectoryFrame::CANCELLED
                                       : TrajectoryFrame::STROBE_TIMEOUT;
    return Trajectory::push(uint8_t(request.marker.source),
                            request.marker.index, request.marker.cycle, status,
                            out);
  }
  case Origin::VISIT: {
    Packet::Visit::Edges edges[2]{};
    const uint32_t raw = micros();
    const Timestamp now = Global::time.now();
    for (unsigned eye = 0; eye < 2; ++eye) {
      const unsigned camera = eye + 1;
      const uint8_t bit = 1u << camera;
      if (state.risenMask & bit)
        edges[eye].rise = now - (raw - state.rise[camera]);
      if (state.fallenMask & bit)
        edges[eye].fall = now - (raw - state.fall[camera]);
    }
    const uint8_t status = !failure    ? TrajectoryFrame::OK
                           : cancelled ? TrajectoryFrame::CANCELLED
                                       : TrajectoryFrame::STROBE_TIMEOUT;
    return Visit::completed(request.marker.source, request.marker.index, status,
                            out, state.release, edges);
  }
  }
}

static void fire(State &state, Timestamp now) {
  state.triggerStart = now;
  state.awaitingTrigger = false;
  writeTrigger(state.active.cameras, HIGH);
}

// Caller excludes the strobe ISRs until the new state and trigger are ready.
static void arm(State &state, const Request &request, bool settling) {
  state.active = request;
  state.triggerDropped = false;
  state.release = state.triggerStart = 0;
  state.exposureLatched = false;
  state.exposureTranslated = false;
  state.finishValid = false;
  state.assertedMask = 0;
  state.risenMask = 0;
  state.fallenMask = 0;
  state.awaitingTrigger = settling;
  state.busy = true;
}

static void begin(State &state, const Request &request) {
  const Timestamp now = Global::time.now();
  if (request.origin == Origin::HOST && now >= request.triggerDeadline)
    return reject(request, triggerTimeout());
  const bool settling = now - Dac::lastMove() < request.settle;
  noInterrupts();
  arm(state, request, settling);
  if (!settling) fire(state, now);
  interrupts();
}

static void startQueued() {
  if (hostState.busy || queue.empty()) return;
  for (unsigned i = 1; i < 4; i++)
    if (states[i].busy) return;
  begin(hostState, queue.pop());
}

bool camerasSupported(uint8_t cameras) {
  return cameras != 0 && (cameras & ~SUPPORTED_CAMERAS) == 0;
}

Outcome enqueue(Protocol::Sequence seq, const Packet::Command::Capture &request,
                Packet::Command::CaptureAccepted &accepted) {
  if (!camerasSupported(request.cameras))
    return REFUSE(Malformed, "Invalid camera mask");
  if (!request.pulse) return REFUSE(Range, "Capture pulse must be positive");
  if (Trajectory::running())
    return REFUSE(Owned, "A playback owns the cameras");
  if (queue.full()) return REFUSE(Full, "Capture queue is full");
  accepted.queue_position = queue.size();
  const Timestamp deadline =
      Global::time.now() + request.settle + CAPTURE_START_MARGIN_US;
  queue.push(Request{Origin::HOST,
                     seq,
                     request.cameras,
                     request.pulse,
                     request.settle,
                     ++frameCounter,
                     {},
                     deadline});
  return nullptr;
}

bool start(Origin origin, const Marker &marker, uint8_t cameras,
           Microseconds pulse) {
  if (!queue.empty() || hostState.busy || !camerasSupported(cameras))
    return false;
  State *available = nullptr;
  for (unsigned i = 1; i < 4; i++) {
    if (states[i].busy && (states[i].active.cameras & cameras)) return false;
    if (!states[i].busy && !available) available = &states[i];
  }
  if (!available) return false;
  begin(*available,
        Request{origin, 0, cameras, pulse, 0, ++frameCounter, marker, 0});
  return true;
}

VisitStart startVisit(const VisitTrigger (&group)[2], uint8_t count,
                      Timestamp latest) {
  if (!count || count > 2 || !queue.empty() || hostState.busy)
    return VisitStart::BUSY;
  uint8_t cameras = 0;
  for (uint8_t i = 0; i < count; ++i) {
    if (!camerasSupported(group[i].cameras) || !group[i].pulse ||
        (cameras & group[i].cameras))
      return VisitStart::BUSY;
    cameras |= group[i].cameras;
  }
  State *available[2]{};
  uint8_t slots = 0;
  for (unsigned i = 1; i < 4; ++i) {
    if (states[i].busy) {
      if (states[i].active.cameras & cameras) return VisitStart::BUSY;
    } else if (slots < count)
      available[slots++] = &states[i];
  }
  if (slots < count) return VisitStart::BUSY;

  noInterrupts();
  const auto now = Global::time.now();
  if (now > latest) {
    interrupts();
    return VisitStart::LATE;
  }
  for (uint8_t i = 0; i < count; ++i) {
    const auto &trigger = group[i];
    auto &state = *available[i];
    arm(state, Request{Origin::VISIT, 0, trigger.cameras, trigger.pulse, 0,
                       ++frameCounter, trigger.marker, 0}, false);
    state.triggerStart = now;
  }
  writeTrigger(cameras, HIGH);
  interrupts();
  return VisitStart::STARTED;
}

void init() {
  attachInterrupt(Board::camera[0].strobe.number, onStrobe<0>, CHANGE);
  attachInterrupt(Board::camera[1].strobe.number, onStrobe<1>, CHANGE);
  attachInterrupt(Board::camera[2].strobe.number, onStrobe<2>, CHANGE);
}

static void tickState(State &state) {
  if (!state.busy) return;
  const Timestamp now = Global::time.now();
  if (state.awaitingTrigger) {
    if (now >= state.active.triggerDeadline)
      return finish(state, triggerTimeout());
    if (now - Dac::lastMove() < state.active.settle) return;
    noInterrupts();
    fire(state, now);
    interrupts();
    return;
  }
  if (now - state.triggerStart >= state.active.pulse) dropTrigger(state);
  if (state.exposureLatched && !state.exposureTranslated) {
    const uint32_t elapsed =
        static_cast<uint32_t>(micros()) - state.exposureRaw;
    state.exposureTime = Global::time.now() - elapsed;
    state.exposureTranslated = true;
  }
  const uint8_t cameras = state.active.cameras;
  const bool exposureOver = state.exposureLatched &&
                            (state.risenMask & cameras) == cameras &&
                            (state.assertedMask & cameras) == 0;
  // A visit reports the trigger release, so it completes only after it.
  const bool released =
      state.active.origin != Origin::VISIT || state.triggerDropped;
  if (exposureOver && released)
    finish(state, nullptr);
  else if (now - state.triggerStart >
           Timestamp(state.active.pulse) + STROBE_MARGIN_US)
    finish(state, strobeTimeout(cameras));
}

void tick() {
  for (auto &state : states) tickState(state);
  // A later request may expire before the FIFO head if it needs less settle
  // time. Retire every expired request while retaining the order of survivors.
  if (!queue.empty()) {
    const Timestamp now = Global::time.now();
    for (uint8_t remaining = queue.size(); remaining > 0; --remaining) {
      const auto request = queue.pop();
      if (now >= request.triggerDeadline)
        reject(request, triggerTimeout());
      else
        queue.push(request);
    }
  }
  startQueued();
}

bool idle() {
  if (!queue.empty()) return false;
  for (const auto &state : states)
    if (state.busy) return false;
  return true;
}

void dropTriggers() {
  // Preserve the active captures' release edges before the power-down delay.
  for (auto &state : states)
    if (state.busy) dropTrigger(state);
  writeTrigger(SUPPORTED_CAMERAS, LOW);
}

void cancelAll(Outcome reason) {
  for (auto &state : states)
    if (state.busy) finish(state, reason, true);
  while (!queue.empty()) reject(queue.pop(), reason);
}

} // namespace Capture
