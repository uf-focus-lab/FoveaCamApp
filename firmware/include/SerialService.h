#pragma once

#include <cstddef>
#include <type_name.h>
#include <Protocol/Protocol.h>

// Bound passive query traffic between playback/capture service passes. Once
// a state-changing packet is handled, drain the ORIGINAL availability snapshot
// so a queued motion command suffix retains pose coalescing. The
// decoder keeps partial COBS state. Idle query throughput stays unchanged when
// timingActive is false. No handler/TX execution-time bound is implied.
namespace SerialService {
constexpr size_t RX_BYTES_PER_PASS = 64;
#ifdef FOVEA_SERIAL_RX_UNBOUNDED
constexpr bool BOUNDED = false; // instrumented pre-change A/B reference only
#else
constexpr bool BOUNDED = true;
#endif
struct Work { size_t bytes = 0, packets = 0; };

// Explicit empty-payload reads only. Unknown and invalid packets are mutations
// for the purpose of bounding a serial pass.
inline bool passiveQuery(const Protocol::RawPacket &packet) {
  if (packet.size() != sizeof(Protocol::Header)) return false;
  switch (packet.validate()) {
  case Protocol::header(Protocol::GET, Protocol::SYS_INFO):
  case Protocol::header(Protocol::GET, Protocol::SYS_VERSION):
  case Protocol::header(Protocol::GET, Protocol::SYS_ENABLE):
  case Protocol::header(Protocol::GET, Protocol::SYS_STATE):
  case Protocol::header(Protocol::GET, Protocol::SYS_TIMESTAMP):
  case Protocol::header(Protocol::GET, Protocol::CFG_LOG):
  case Protocol::header(Protocol::GET, Protocol::CFG_LPF):
  case Protocol::header(Protocol::GET, Protocol::CFG_BIAS): return true;
  default: return false;
  }
}

template <bool Bounded = BOUNDED, class SerialPort, class Decoder, class Handler>
Work receive(SerialPort &serial, Decoder &decoder, Handler handle,
             bool timingActive = true) {
  Work work;
  bool mutationSuffix = false;
  // Snapshot availability, matching the original foreground loop. Newly
  // arriving bytes never extend this pass, even in the A/B reference build.
  for (int available = serial.available(); available > 0; --available) {
    if (Bounded && timingActive && !mutationSuffix && work.bytes >= RX_BYTES_PER_PASS) break;
    const auto byte = serial.read();
    ++work.bytes;
    // RX reports a reset-to-empty after malformed input as well as a sealed
    // frame; never call get() on that empty state.
    if (byte >= 0 && decoder.recv(byte) && decoder.len() > 0) {
      if (!handle(decoder.get())) mutationSuffix = true;
      ++work.packets;
      if (Bounded && timingActive && !mutationSuffix) break;
    }
  }
  return work;
}
} // namespace SerialService
