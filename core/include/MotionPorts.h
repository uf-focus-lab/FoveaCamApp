// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <Motion/Calibration.h>
#include <Stream/Stream.h>
#include <Threading/Leaky.h>
#include <pointer.h>

// Payloads a brick's OUT port carries into the motion stream, and the
// latest-wins source stream a brick hangs such a port on.
namespace Motion {

constexpr const char *TRACK_TAG = "motion-track";
constexpr const char *SETPOINT_TAG = "motion-setpoint";

// A target in the wide angular frame at trusted host time `atNs`.
struct TrackSample : Shared<TrackSample> {
  Vec2 direction; // rad
  Vec2 velocity;  // rad/s
  double distanceMm = PARALLEL;
  int64_t atNs = 0;
  uint32_t maxAgeUs = 1'000'000;
};

// Where a lane should point, per eye [L, R]; `Direction` uses value[0] for
// both eyes through the stereo geometry at `distanceMm`.
struct Setpoint : Shared<Setpoint> {
  enum class Kind : uint8_t { Volts, Angles, Direction };
  Kind kind = Kind::Volts;
  Vec2 value[2];
  double distanceMm = PARALLEL;
  int64_t atNs = 0;
};

template <class P> class PortSource : public ::Stream<P> {
public:
  using Ptr = std::shared_ptr<PortSource>;
  static Ptr create() { return std::make_shared<PortSource>(); }
  ~PortSource() {
    slot_->close();
    this->shutdown();
  }

  void push(P item) {
    try {
      slot_->write(item);
    } catch (Threading::EOS &) {
    }
  }

protected:
  void start() override {}
  void stop() override {}
  P iterate() override {
    P item;
    try {
      slot_->take(item, true);
    } catch (Threading::EOS &) {
      throw StopIteration();
    }
    return item;
  }

private:
  const typename Threading::Leaky<typename P::element_type>::Ptr slot_ =
      Threading::Leaky<typename P::element_type>::create();
};

} // namespace Motion
