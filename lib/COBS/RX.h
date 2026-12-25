// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <cstddef>
#include <cstdint>

#include "TX.h"

namespace COBS {

// Zero-delimited COBS decoder in a fixed buffer. A frame that decodes to
// more than MaxPacketSize bytes, or has a zero inside a code block, is
// discarded up to the next delimiter; decoding resumes there.
class RX {
public:
  // Feeds one byte. True when it completed a non-empty frame, which stays
  // readable through data() and len() until the next call.
  bool recv(uint8_t byte) {
    if (complete) {
      complete = false;
      length = 0;
    }
    if (byte == 0) {
      const bool whole = !discarding && pending > 0 && counter == 0;
      if (!whole && (discarding || counter != 0)) ++discarded_;
      length = whole ? pending : 0;
      complete = whole;
      reset();
      return whole;
    }
    if (discarding) return false;
    if (counter == 0) {
      if (started && !append(0)) return false;
      started = true;
      counter = byte - 1;
      return false;
    }
    --counter;
    append(byte);
    return false;
  }

  const uint8_t *data() const { return buffer; }
  size_t len() const { return complete ? length : 0; }
  // Bytes of a frame came, but not its delimiter.
  bool partial() const { return started || discarding; }
  void abandon() {
    if (partial()) ++discarded_;
    reset();
  }
  // Frames dropped as malformed, oversized or abandoned.
  uint32_t discarded() const { return discarded_; }

private:
  uint8_t buffer[MaxPacketSize];
  size_t pending = 0, length = 0;
  uint8_t counter = 0;
  bool started = false, discarding = false, complete = false;
  uint32_t discarded_ = 0;

  void reset() {
    pending = 0;
    counter = 0;
    started = false;
    discarding = false;
  }
  bool append(uint8_t byte) {
    if (pending == sizeof(buffer)) {
      discarding = true;
      return false;
    }
    buffer[pending++] = byte;
    return true;
  }
};

} // namespace COBS
