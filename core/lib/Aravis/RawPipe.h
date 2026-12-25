// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

// Camera pipes carrying sensor bytes. A raw pipe offers the unpacked container
// (frame->raw, copied before the frame is released); a raw12p pipe offers the
// packed wire buffer straight from the capture loop and fans it out to
// in-process taps (the compress brick). spec: docs/spec/orchestration/core-frame-bricks.md#raw-pipe

#include <atomic>
#include <memory>
#include <mutex>
#include <vector>

#include "Brick.h"
#include "Stream.h"

namespace Arv {

class RawFrameFanout;

// One frame of a raw pipe into its ring, record taps and compressors.
void offerRaw(const Pixels &mat, uint64_t seq, const Pipe::FrameInfo &info,
              const ShmRing::FrameMeta &meta, Pipe::FrameSink &sink,
              RawFrameFanout &fanout, Meter::ThreadMeter *meter);

// A camera-rooted brick that can feed a compressor with the same bytes it
// publishes to SHM, in tight rows. Packed and unpacked inputs share the tap.
class RawFrameBrick : public Brick {
public:
  ~RawFrameBrick() override;
  void detach() final;
  void openTap(const TapChannel::Ptr &channel);
  void closeTap(const TapChannel::Ptr &channel);
  size_t slotBytes() const { return maxBytes_; }

protected:
  RawFrameBrick(std::string id, std::string kind, Brick::Input input,
                const Pipe::PipeSpec &spec);
  RawFrameFanout &fanout() { return *fanout_; }

private:
  const size_t maxBytes_;
  std::unique_ptr<RawFrameFanout> fanout_;
};

} // namespace Arv
