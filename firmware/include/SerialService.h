// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <cstddef>
#include <cstdint>

// One bounded receive pass of the main loop. The decoder keeps a partial
// frame across passes, so the bound never drops bytes. The handler gets each
// decoded frame as (bytes, size), valid only during the call.
namespace SerialService {

constexpr size_t BYTES_PER_PASS = 512;
constexpr size_t PACKETS_PER_PASS = 4;

struct Work {
  size_t bytes = 0, packets = 0;
};

template <class Port, class Decoder, class Handler>
Work receive(Port &port, Decoder &decoder, Handler handle) {
  Work work;
  while (work.bytes < BYTES_PER_PASS && work.packets < PACKETS_PER_PASS &&
         port.available() > 0) {
    const int byte = port.read();
    ++work.bytes;
    if (byte >= 0 && decoder.recv(uint8_t(byte))) {
      handle(decoder.data(), decoder.len());
      ++work.packets;
    }
  }
  return work;
}

} // namespace SerialService
