// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// One bounded receive pass: at most BYTES_PER_PASS bytes and
// PACKETS_PER_PASS packets, a partial frame survives between passes, and
// malformed input never hides the next good frame.
#include <COBS/RX.h>
#include <COBS/TX.h>
#include <cstdio>
#include <cstdlib>
#include <vector>

#include "../firmware/include/SerialService.h"

#define CHECK(cond)                                                            \
  do {                                                                         \
    if (!(cond)) {                                                             \
      std::fprintf(stderr, "%s:%d: CHECK failed: %s\n", __FILE__, __LINE__,    \
                   #cond);                                                     \
      std::exit(1);                                                            \
    }                                                                          \
  } while (0)

using SerialService::BYTES_PER_PASS;
using SerialService::PACKETS_PER_PASS;
using Bytes = std::vector<uint8_t>;

struct Input {
  Bytes bytes;
  size_t cursor = 0;
  int available() { return int(bytes.size() - cursor); }
  int read() { return cursor < bytes.size() ? bytes[cursor++] : -1; }
};

void append(Input &in, const Bytes &payload) {
  COBS::TX tx;
  CHECK(tx.encode(payload));
  in.bytes.insert(in.bytes.end(), tx.data(), tx.data() + tx.size());
}

// The USB driver's count is `uncounted` bytes too low.
struct Miscounted : Input {
  int uncounted = 90;
  int available() { return Input::available() - uncounted; }
};

using SerialService::FrameTimer;
constexpr uint64_t TIMEOUT = Protocol::Limits::FRAME_TIMEOUT_US;

// One loop pass at `now` over the bytes `sent` since the last one.
struct Loop {
  Input in;
  COBS::RX rx;
  FrameTimer timer;
  std::vector<Bytes> frames;
  unsigned timeouts = 0;
  void pass(uint64_t now, const Bytes &sent = {}) {
    in.bytes.insert(in.bytes.end(), sent.begin(), sent.end());
    const auto work = SerialService::receive(in, rx, [&](const uint8_t *frame, size_t size) {
      frames.emplace_back(frame, frame + size);
    });
    timeouts += timer.expire(rx, work, now);
  }
};

Bytes frame(const Bytes &payload) {
  Input in;
  append(in, payload);
  return in.bytes;
}

void miscounted() {
  Miscounted in;
  COBS::RX rx;
  for (uint8_t i = 1; i <= 3; i++) {
    append(in, {i, i});
    unsigned frames = 0;
    SerialService::receive(in, rx, [&](const uint8_t *, size_t) { ++frames; });
    CHECK(frames == 1);
  }
  std::puts("a byte count that is too low parks nothing: OK");
}

void timeouts() {
  const Bytes request = {1, 2, 3, 4}, next = {5, 6, 7};
  const Bytes wire = frame(request);
  const Bytes head(wire.begin(), wire.begin() + 3), tail(wire.begin() + 3, wire.end());

  Loop split;
  split.pass(1000, head);
  split.pass(1000 + TIMEOUT - 1);
  split.pass(1000 + TIMEOUT - 1, tail);
  split.pass(1000 + 2 * TIMEOUT);
  CHECK(split.timeouts == 0 && split.frames == std::vector<Bytes>{request});

  Loop cut;
  cut.pass(1000, head);
  cut.pass(1000 + TIMEOUT);
  CHECK(cut.timeouts == 1 && cut.rx.discarded() == 1);
  cut.pass(2000 + TIMEOUT, frame(next));
  cut.pass(2000 + 9 * TIMEOUT);
  CHECK(cut.timeouts == 1 && cut.frames == std::vector<Bytes>{next});

  // The loop stalled, not the host: the rest was already there.
  Loop stalled;
  stalled.pass(1000, head);
  stalled.pass(1000 + 5 * TIMEOUT, tail);
  CHECK(stalled.timeouts == 0 && stalled.frames == std::vector<Bytes>{request});

  // An oversized frame without a delimiter.
  Loop endless;
  endless.pass(1000, Bytes(2 * COBS::MaxPacketSize, 0xFF));
  endless.pass(1001);
  endless.pass(1001 + TIMEOUT);
  CHECK(endless.timeouts == 1);
  endless.pass(2000 + TIMEOUT, frame(next));
  CHECK(endless.frames == std::vector<Bytes>{next});
  std::puts("frame timeout: split, cut, stalled loop, oversized: OK");
}

int main() {
  miscounted();
  timeouts();
  // Maximum frames: one pass never takes more than the byte budget, and a
  // frame split across passes arrives whole.
  Bytes large(COBS::MaxPacketSize);
  for (size_t i = 0; i < large.size(); ++i) large[i] = uint8_t(i);
  Input in;
  for (int i = 0; i < 4; i++) append(in, large);
  append(in, {4, 0, 8});
  COBS::RX rx;
  std::vector<Bytes> received;
  unsigned passes = 0;
  while (in.available()) {
    const auto work = SerialService::receive(
        in, rx, [&](const uint8_t *frame, size_t size) { received.emplace_back(frame, frame + size); });
    CHECK(work.bytes <= BYTES_PER_PASS && work.packets <= PACKETS_PER_PASS);
    CHECK(work.bytes == BYTES_PER_PASS || !in.available() ||
          work.packets == PACKETS_PER_PASS);
    ++passes;
  }
  CHECK(passes == (in.bytes.size() + BYTES_PER_PASS - 1) / BYTES_PER_PASS);
  CHECK(received.size() == 5);
  for (int i = 0; i < 4; i++) CHECK(received[i] == large);
  CHECK((received[4] == Bytes{4, 0, 8}));
  std::puts("byte budget, frames split across passes: OK");

  // Small frames: the packet budget ends the pass, the rest waits.
  Input many;
  for (uint8_t i = 1; i <= 10; i++) append(many, {i, i});
  COBS::RX small;
  received.clear();
  auto work = SerialService::receive(
      many, small, [&](const uint8_t *frame, size_t size) { received.emplace_back(frame, frame + size); });
  CHECK(work.packets == PACKETS_PER_PASS && received.size() == PACKETS_PER_PASS);
  CHECK(work.bytes == PACKETS_PER_PASS * 4);
  while (many.available())
    SerialService::receive(many, small, [&](const uint8_t *frame, size_t size) {
      received.emplace_back(frame, frame + size);
    });
  CHECK(received.size() == 10);
  for (uint8_t i = 1; i <= 10; i++) CHECK((received[i - 1] == Bytes{i, i}));
  std::puts("packet budget, nothing dropped: OK");

  // Garbage and a truncated frame recover on the next delimiter.
  Input noisy;
  noisy.bytes = {5, 12, 0, 0, 7, 1, 2};
  noisy.bytes.push_back(0);
  append(noisy, {2, 3, 4});
  COBS::RX decoder;
  unsigned good = 0;
  while (noisy.available())
    SerialService::receive(noisy, decoder, [&](const uint8_t *frame, size_t size) {
      CHECK((Bytes(frame, frame + size) == Bytes{2, 3, 4}));
      ++good;
    });
  CHECK(good == 1);
  std::puts("malformed input recovers: OK");

  // Bytes arriving during a handler wait for a later pass if the budget ends.
  Input live;
  for (int i = 0; i < 4; i++) append(live, {9, 9});
  COBS::RX liveDecoder;
  unsigned handled = 0;
  work = SerialService::receive(live, liveDecoder, [&](const uint8_t *, size_t) {
    if (++handled == 1) append(live, {7, 7});
  });
  CHECK(work.packets == PACKETS_PER_PASS && live.available() == 4);
  std::puts("no unbounded drain: OK");
}
