// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <cstddef>
#include <cstdint>

#include <Protocol/Limits.h>

// One bounded receive pass of the main loop, until the port has no byte left:
// the count it reports is not asked for. The decoder keeps a partial frame
// across passes, so the bound never drops bytes. The handler gets each decoded
// frame as (bytes, size), valid only during the call.
namespace SerialService {

constexpr size_t BYTES_PER_PASS = 512;
constexpr size_t PACKETS_PER_PASS = 4;

struct Work {
  size_t bytes = 0, packets = 0;
};

template <class Port, class Decoder, class Handler>
Work receive(Port &port, Decoder &decoder, Handler handle) {
  Work work;
  while (work.bytes < BYTES_PER_PASS && work.packets < PACKETS_PER_PASS) {
    const int byte = port.read();
    if (byte < 0) break;
    ++work.bytes;
    if (decoder.recv(uint8_t(byte))) {
      handle(decoder.data(), decoder.len());
      ++work.packets;
    }
  }
  return work;
}

// Finds a port count that is wrong: what is left after a pass, when the next
// pass then reads nothing.
class CountCheck {
  int left = 0, reported = 0;

public:
  // The wrong count when it is new, else 0.
  template <class Port> int check(Port &port, const Work &work) {
    int wrong = 0;
    if (!work.bytes && left != reported) wrong = reported = left;
    left = port.available();
    return wrong;
  }
};

// Drops a frame still incomplete FRAME_TIMEOUT_US after its first byte, so the
// next one decodes on its own. Bytes that already wait count as arrived.
class FrameTimer {
  uint64_t since = 0;
  bool waiting = false;

public:
  template <class Decoder>
  bool expire(Decoder &decoder, const Work &work, uint64_t now) {
    if (!decoder.partial()) {
      waiting = false;
      return false;
    }
    if (!waiting || work.packets) since = now;
    waiting = true;
    if (work.bytes || now - since < Protocol::Limits::FRAME_TIMEOUT_US)
      return false;
    decoder.abandon();
    waiting = false;
    return true;
  }
};

} // namespace SerialService
