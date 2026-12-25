// Copyright (c) 2026 Yuxuan Zhang. Licensed under the MIT license.
#pragma once

// The controller's exposure records split per eye and joined with the recorded
// frame each produced. Not synchronized.
// spec: docs/spec/orchestration/capture-recording.md#exposure-records

#include <array>
#include <cstdint>
#include <deque>
#include <functional>
#include <map>
#include <memory>
#include <optional>
#include <set>
#include <string>
#include <vector>

#include "MotionStream.h"

namespace Record {

/** A frame as it was written. */
struct WrittenFrame {
  uint32_t seq = 0;
  int64_t logTimeNs = 0, tNs = 0;
};

class ExposureJoin {
public:
  using Exposure = std::shared_ptr<const Motion::ExposureRecord>;
  static constexpr int64_t HOLD_NS = 1'000'000'000;
  /** The sequence of an exposure that never met a frame; its log time is the
   *  trigger's. */
  static constexpr int UNMATCHED = -1;

  struct Out {
    /** One record of one eye, as JSON. */
    std::function<void(std::string json)> post;
    /** The first use of a calibration, before the record that names it. */
    std::function<void(const std::string &id)> calibration;
    /** An eye's frames moved against its exposures. */
    std::function<void(std::string detail)> slip;
  };

  /** `joined`: whether the frames of L and R are recorded. With `named`, an
   *  exposure's target is the name its visit was given, else its visit ID. */
  ExposureJoin(std::array<bool, 2> joined, bool named, Out out);

  void nameVisit(uint32_t visitId, std::string target) { names_[visitId] = std::move(target); }
  void addExposure(const Exposure &record, int64_t nowNs);
  void addFrame(int eye, const WrittenFrame &frame, int64_t nowNs);
  /** Writes exposures that waited longer than the hold, all of them with
   *  `all`, and forgets frames that never met one. */
  void flush(int64_t nowNs, bool all);

private:
  struct Pending {
    Exposure record;
    int64_t ordinal = 0, atNs = 0;
  };
  struct Held {
    WrittenFrame frame;
    int64_t atNs = 0;
  };
  // Exposures in order meet frames in order, `seq = ordinal + offset`. Capture
  // times anchor the offset and verify every exposure with a strobe.
  struct Eye {
    std::deque<Pending> exposures;
    std::deque<Held> frames;
    int64_t nextOrdinal = 0;
    std::optional<int64_t> offset;
    std::optional<int64_t> lost; // the offset before a verification failed
  };

  void drain(int eye, int64_t nowNs, bool flushing, bool all);
  bool anchor(int eye);
  void write(int eye, const Motion::ExposureRecord &record, const WrittenFrame *frame);

  const std::array<bool, 2> joined_;
  const bool named_;
  const Out out_;
  Eye eyes_[2];
  std::map<uint32_t, std::string> names_;
  std::set<std::string> calibrations_;
};

/** A double as JSON.stringify writes it. */
std::string jsonNumber(double v);

} // namespace Record
