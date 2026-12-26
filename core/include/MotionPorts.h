// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <Motion/Calibration.h>
#include <Motion/Fit.h>
#include <Stream/Stream.h>
#include <Threading/Leaky.h>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <deque>
#include <functional>
#include <mutex>
#include <pointer.h>

// Payloads a brick's OUT port carries into the motion stream, and the
// latest-wins source stream a brick hangs such a port on.
namespace Motion {

constexpr const char *TRACK_TAG = "motion-track";
constexpr const char *SETPOINT_TAG = "motion-setpoint";
constexpr const char *EXPOSURE_TAG = "motion-exposure";

// A target in the wide angular frame at trusted host time `atNs`.
struct TrackSample : Shared<TrackSample> {
  Vec2 direction; // rad
  Vec2 velocity;  // rad/s
  double distanceMm = PARALLEL;
  int64_t atNs = 0;
  uint32_t maxAgeUs = 1'000'000;
  // Told on the stream's thread whether a mirror follows this sample as it is.
  // Not told for one a newer sample overtakes, nor while no stream reads it.
  std::function<void(bool)> answer;
};

// Where a lane should point, per eye [L, R]; `Direction` uses value[0] for
// both eyes through the stereo geometry at `distanceMm`.
struct Setpoint : Shared<Setpoint> {
  enum class Kind : uint8_t { Volts, Angles, Direction };
  Kind kind = Kind::Volts;
  Vec2 value[2];
  double distanceMm = PARALLEL;
  int64_t atNs = 0;
  // Told on the link's thread whether the stream took it: no fault, or the
  // fault and the eye (0 = L). Not told while no stream follows it.
  std::function<void(Fault, int)> answer;
};

// One camera's view of a fired exposure, for the frame that carries it.
// Times are trusted host ns; `plannedOpenUs` is the exact controller-time
// schedule.
struct ExposureEvent : Shared<ExposureEvent> {
  static constexpr uint32_t UNLABELLED = UINT32_MAX;
  uint8_t camera = 0; // CAMERA_C, CAMERA_L or CAMERA_R
  int64_t openNs = 0, closeNs = 0;
  uint64_t plannedOpenUs = 0;
  uint32_t pulseUs = 0;
  uint64_t requestId = 0;
  uint32_t occurrence = 0;
  // The request's labels, UNLABELLED when it gave none.
  uint32_t slot = UNLABELLED, program = UNLABELLED;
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
  // Nothing more comes: every reader ends.
  void end() {
    slot_->close();
    this->shutdown();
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

// Every pushed item in order: a full queue drops its oldest and counts it.
// Pushing never blocks; items pushed while nothing listens are dropped at the
// next start.
template <class P> class PortQueue : public ::Stream<P> {
public:
  using Ptr = std::shared_ptr<PortQueue>;
  static constexpr size_t DEPTH = 1024;
  static Ptr create() { return std::make_shared<PortQueue>(); }
  ~PortQueue() {
    {
      std::scoped_lock lk(mtx_);
      closed_ = true;
    }
    cv_.notify_all();
    this->shutdown();
  }

  void push(P item) {
    {
      std::scoped_lock lk(mtx_);
      if (closed_ || !listening_)
        return;
      if (items_.size() == DEPTH) {
        items_.pop_front();
        dropped_.fetch_add(1, std::memory_order_relaxed);
      }
      items_.push_back(std::move(item));
    }
    cv_.notify_one();
  }
  uint64_t dropped() const { return dropped_.load(std::memory_order_relaxed); }

protected:
  void start() override {
    std::scoped_lock lk(mtx_);
    items_.clear();
    listening_ = true;
  }
  void stop() override {
    std::scoped_lock lk(mtx_);
    listening_ = false;
    items_.clear();
  }
  P iterate() override {
    std::unique_lock lk(mtx_);
    cv_.wait_for(lk, std::chrono::milliseconds(50), [&] { return closed_ || !items_.empty(); });
    if (closed_)
      throw StopIteration();
    if (items_.empty())
      return nullptr;
    P item = std::move(items_.front());
    items_.pop_front();
    return item;
  }

private:
  std::mutex mtx_;
  std::condition_variable cv_;
  std::deque<P> items_;
  std::atomic<uint64_t> dropped_ = 0;
  bool closed_ = false, listening_ = false;
};

} // namespace Motion
