// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include <arv.h>

#include "Error.h"
#include "Stream.h"

namespace Arv {

static constexpr guint64 BUFFER_POP_TIMEOUT_US = 100000;

static const Camera *index(const Camera::Ptr &key) { return key.get(); }

// Global registry to ensure the same camera always maps to the same stream
static RefCount::Map<Camera::Ptr, Stream, &index> registry;

Stream::Ptr Stream::get(Camera::Ptr camera) { return registry.get(camera); }

extern ArvCamera *checkCamera(ArvCamera *cam);
Stream::Stream(const Camera::Ptr &camera) : camera(camera) {
  checkCamera(camera->get());
};

Stream::~Stream() { shutdown(); }

void Stream::start() {
  if (stream)
    return;
  std::unique_ptr<ArvStream, GObjectUnref> created(
      arv_camera_create_stream(camera->get(), nullptr, nullptr, &Error::error));
  Error::check("arv_camera_create_stream");
  if (!ARV_IS_STREAM(created.get()))
    throw Error("Failed to create stream object");
  size_t payload = arv_camera_get_payload(camera->get(), &Error::error);
  Error::check("arv_camera_get_payload");
  // 4 buffers, not 2: with only two, the camera has ZERO slack while the
  // consumer copies the popped buffer — any >1-frame-interval hiccup on the
  // stream thread underruns and drops at 60 fps. Buffers return to the pool
  // immediately after the `Frame::create` copy (iterate()), so four is
  // plenty; cost is 2 extra payloads (~8 MB each at 12-bit full-res).
  for (int i = 0; i < 4; i++)
    arv_stream_push_buffer(created.get(), arv_buffer_new_allocate(payload));
  arv_camera_set_acquisition_mode(
      camera->get(), ARV_ACQUISITION_MODE_CONTINUOUS, &Error::error);
  Error::check("arv_camera_set_acquisition_mode");
  camera->refresh_frame_exposure();
  arv_camera_start_acquisition(camera->get(), &Error::error);
  Error::check("arv_camera_start_acquisition");
  stream = std::move(created);
}

void Stream::stop() {
  if (!stream)
    return;
  const auto stopping = std::move(stream);
  arv_camera_stop_acquisition(camera->get(), &Error::error);
  Error::check("arv_camera_stop_acquisition");
}

void Stream::addBufferTap(BufferTap *tap) {
  if (!tap)
    return;
  std::scoped_lock lock(tapMutex_);
  bufferTaps_.insert(tap);
  tapCount_.store(static_cast<uint32_t>(bufferTaps_.size()),
                  std::memory_order_relaxed);
}

void Stream::removeBufferTap(BufferTap *tap) {
  std::scoped_lock lock(tapMutex_);
  bufferTaps_.erase(tap);
  tapCount_.store(static_cast<uint32_t>(bufferTaps_.size()),
                  std::memory_order_relaxed);
}

void Stream::dispatchBufferTaps(ArvBuffer *buffer, int64_t clockOffsetNs) {
  // Fast-path gate: no taps ⇒ a single relaxed load + branch, no lock taken.
  if (tapCount_.load(std::memory_order_relaxed) == 0)
    return;
  std::scoped_lock lock(tapMutex_);
  for (auto *tap : bufferTaps_)
    tap->onBuffer(buffer, clockOffsetNs);
}

Frame::Ptr Stream::iterate() {
  if (!stream)
    throw Error("Stream not started");
  auto buffer = arv_stream_timeout_pop_buffer(stream.get(), BUFFER_POP_TIMEOUT_US);
  if (!buffer)
    return nullptr;
  struct Requeue {
    ArvStream *stream;
    ArvBuffer *buffer;
    ~Requeue() { arv_stream_push_buffer(stream, buffer); }
  } requeue{stream.get(), buffer};
  // Owner-applied dt (unified-time): every frame is stamped with the camera's
  // calibrated clock offset at THIS choke point — atomic read per frame, so a
  // mid-task recalibration swaps cleanly between frames (never torn). Read once
  // and share with the buffer taps so their deviceTimestamp matches the Frame.
  const int64_t clockOffsetNs = camera->get_clock_offset_ns();
  // Pre-Frame ArvBuffer tap: fire BEFORE Frame::create (which unpacks packed
  // 12p → 16-bit) and BEFORE the requeue — the only window the verbatim packed
  // wire payload is alive. Gated (zero cost when no tap is registered).
  dispatchBufferTaps(buffer, clockOffsetNs);
  if (arv_buffer_get_status(buffer) != ARV_BUFFER_STATUS_SUCCESS) {
    const uint64_t n = badBuffers_.fetch_add(1, std::memory_order_relaxed) + 1;
    if ((n & (n - 1)) == 0)
      WARN("camera stream %p skipped %llu incomplete buffers (last: %s)",
           static_cast<void *>(this), static_cast<unsigned long long>(n),
           Arv::status(arv_buffer_get_status(buffer)).c_str());
    return nullptr;
  }
  return Frame::create(buffer, clockOffsetNs, camera->get_frame_exposure_us());
}

} // namespace Arv
