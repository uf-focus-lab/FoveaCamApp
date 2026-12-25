// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// The rig of core/test/support/rig-tracked-tour.ts in virtual time: the fitted
// eye models, the measured mirror records on the controller, a 100 V range,
// and the strip's segment moving in the wide camera as a track.
#pragma once

#include <map>
#include <optional>
#include <string>
#include <vector>

#include "ImmFilter.h"
#include "eye-models.h"
#include "world.h"

namespace Virtual {

using Motion::Vec2;

constexpr double DEG = 3.14159265358979323846 / 180;
constexpr double WIDE_ROW_PX = 590;

inline Vec2 directionOf(double x, double y) {
  return {std::atan((x - WIDE_CX) / WIDE_F), std::atan((y - WIDE_CY) / WIDE_F)};
}
inline double pxOf(double rad) { return WIDE_CX + WIDE_F * std::tan(rad); }

struct RigOptions {
  Motion::Profile profile = Motion::Profile::Lifted;
  const Motion::EyeModel (&eyes)[2] = S23_EYES;
  double rangeVolts = 100;
  Costs costs = {};
  Motion::Stream::Options stream = {};
};

class Rig {
public:
  explicit Rig(RigOptions options = {});
  ~Rig();

  World world;
  Motion::CalibrationInput calibration;
  std::vector<Motion::ExposureRecord> exposures;
  std::vector<Motion::FaultRecord> faults;
  // Every exposure record with its path, every fault and, once shut down, the
  // stream's counters, one a line, digit for digit.
  std::string notes;
  // Whether the host's JS loop answers the stream's and the link's probes.
  bool responsive = true;

  Motion::Stream &stream() { return world.stream(); }
  int64_t now() { return world.nowNs(); }
  // Fires each trigger's strobe for `openUs`, both eyes.
  void strobes(uint32_t openUs, uint32_t readoutUs = 0);
  void follow(uint8_t eyes, Vec2 direction);
  void home();
  // A scan of one eye found first, as the app does, then started.
  Motion::ScanTiming scan(int eye, Motion::Program program, int64_t *anchorNs = nullptr);
  // Switches the mirror output without waiting for the answer.
  void post(bool on);
  // Closes the stream, then the host dies. What of it leaves the mirrors
  // moving or powered.
  std::vector<std::string> shutDown();

  double peakVolts = 0;
  // Samples the command and the modelled mirror every 5 ms from now on.
  void watchPeak();

private:
  const Motion::Profile profile_;
  Controller::Response ask(Protocol::Method method, Protocol::Property property,
                           const std::vector<uint8_t> &payload);
  Controller::Listeners<Motion::ExposureRecord>::Subscription exposureSub_;
  Controller::Listeners<Motion::FaultRecord>::Subscription faultSub_;
};

// A sawtooth or strip: one row and its flyback, along `axisRad`.
Motion::Shape strip(uint32_t rowUs, double ampRad, double axisRad, uint32_t flybackUs = 8000);
Motion::Shape ring(uint32_t periodUs, double ampRad, double axisRad = 0);

// The native IMM brick's track output: a sample per measurement.
class ImmTrack {
public:
  explicit ImmTrack(double maxGapMs = 500) : maxGapNs_(int64_t(maxGapMs * 1e6)) {}
  // The filtered state at `atNs`, after a measurement there; none for a
  // measurement out of order.
  std::optional<Motion::TrackInput> ingest(double xPx, double yPx, int64_t atNs,
                                           uint32_t maxAgeUs, double distanceMm = Motion::PARALLEL);
  void miss(int64_t atNs);

private:
  const Imm::Tuning tuning_{};
  const int64_t maxGapNs_;
  Imm::AxisImm x_{tuning_}, y_{tuning_};
  int64_t lastNs_ = -1;
};

// The segment's x in wide px `t` s into its motion: a 2 s sine, or a triangle
// at 1280 px/s, both starting at `phase` of their period.
struct SegmentMotion {
  enum class Kind { Sine, Triangle } kind = Kind::Sine;
  double phase = 0, amplitudePx = 195, speedPxS = 1280;
  struct State {
    double x, v;
  };
  State at(double t) const;
};

// One tracked tour of rig-tracked-tour.ts `run`.
struct TourCase {
  enum class Shape { Point, LineX, LineY, Ring } shape = Shape::LineX;
  bool imm = false;
  SegmentMotion motion;
  double seconds = 4;
  uint32_t seed = 7;
  double noisePx = 0.7;
};
struct TourResult {
  int ok[2] = {0, 0}, okLate[2] = {0, 0};
  std::map<std::string, int> statuses, faults;
  int planFaults = 0, faultedProbes = 0;
  uint64_t underruns = 0, restarts = 0, shifts = 0;
  bool refused = false;
  double peakVolts = 0;
  std::vector<double> ageMs, errPx;
  struct Aim {
    int eye;
    double truePx, drawnPx;
    std::optional<double> shiftPx;
    double ageMs;
  };
  std::vector<Aim> aims;
};
TourResult fly(Rig &rig, const TourCase &c, const std::function<void(double seconds)> &each = {});

double quantile(std::vector<double> values, double f);
inline double median(const std::vector<double> &values) { return quantile(values, 0.5); }
std::string statusOf(const Motion::ExposureRecord &r);

} // namespace Virtual
