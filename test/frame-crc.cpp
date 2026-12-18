// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Frame integrity: the CRC-16 rejects two frames merged by a lost delimiter,
// every single- and double-bit error and every burst of up to 16 bits.
#include <COBS/RX.h>
#include <COBS/TX.h>
#include <Protocol/Packet.h>
#include <cstdio>
#include <cstdlib>
#include <random>
#include <vector>

using Protocol::RawPacket;

#define CHECK(cond)                                                            \
  do {                                                                         \
    if (!(cond)) {                                                             \
      std::printf("CHECK failed at line %d: %s\n", __LINE__, #cond);           \
      std::exit(1);                                                            \
    }                                                                          \
  } while (0)

std::mt19937 rng(20261218);

RawPacket randomPacket(size_t payload) {
  RawPacket p(Protocol::Method::ACK, Protocol::Property(1 + rng() % 13),
              uint16_t(rng()));
  std::vector<uint8_t> data(payload);
  for (auto &b : data) b = uint8_t(rng());
  p.setData(data.data(), data.size());
  p.finalize();
  return p;
}

std::vector<uint8_t> encode(const RawPacket &p) {
  COBS::TX tx;
  CHECK(tx.encode(p.bytes(), p.size()));
  return {tx.data(), tx.data() + tx.size()};
}

bool accepted(const std::vector<uint8_t> &decoded) {
  return RawPacket(decoded.data(), decoded.size()).validate() !=
         Protocol::INVALID;
}

void knownValue() {
  const uint8_t text[] = {'1', '2', '3', '4', '5', '6', '7', '8', '9'};
  CHECK(Protocol::crc16(text, sizeof text) == 0x29B1);
  const auto p = randomPacket(Packet::MAX_PAYLOAD);
  CHECK(p.size() == Protocol::MAX_PACKET);
  CHECK(accepted({p.bytes(), p.bytes() + p.size()}));
}

void mergedFrames() {
  for (int i = 0; i < 2000; i++) {
    const auto a = randomPacket(rng() % 120);
    const auto b = randomPacket(rng() % 120);
    auto wire = encode(a);
    wire.pop_back(); // the delimiter is lost
    const auto tail = encode(b);
    wire.insert(wire.end(), tail.begin(), tail.end());
    COBS::RX rx;
    int frames = 0;
    for (uint8_t byte : wire)
      if (rx.recv(byte)) {
        frames++;
        CHECK(!accepted({rx.data(), rx.data() + rx.len()}));
      }
    CHECK(frames == 1);
  }
}

void bitErrors() {
  for (size_t payload : {size_t(0), size_t(3), size_t(85), Packet::MAX_PAYLOAD}) {
    const auto p = randomPacket(payload);
    const std::vector<uint8_t> good(p.bytes(), p.bytes() + p.size());
    const size_t bits = good.size() * 8;
    for (size_t i = 0; i < bits; i++) {
      auto bad = good;
      bad[i / 8] ^= uint8_t(1u << (i % 8));
      CHECK(!accepted(bad));
      for (size_t j = i + 1; j < bits; j += 1 + rng() % 7) {
        auto twice = bad;
        twice[j / 8] ^= uint8_t(1u << (j % 8));
        CHECK(!accepted(twice));
      }
    }
    for (size_t length = 2; length <= 16; length++)
      for (size_t start = 0; start + length <= bits; start++) {
        const uint32_t pattern =
            (rng() & ((1u << length) - 1)) | 1u | (1u << (length - 1));
        auto bad = good;
        for (size_t k = 0; k < length; k++)
          if (pattern >> k & 1)
            bad[(start + k) / 8] ^= uint8_t(1u << ((start + k) % 8));
        CHECK(!accepted(bad));
      }
  }
}

int main() {
  knownValue();
  mergedFrames();
  bitErrors();
  std::puts("frame-crc: merged frames, bit errors and bursts rejected");
  return 0;
}
