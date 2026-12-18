// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include "bench.h"

#include <array>
#include <cmath>
#include <fcntl.h>
#include <sys/socket.h>
#include <unistd.h>

#include <COBS/RX.h>
#include <COBS/TX.h>

#include "../../firmware/include/Board.h"
#include "../../firmware/include/Firmware.h"
#include "../../firmware/include/Global.h"
#include "../../firmware/include/Safety.h"
#include "sim.h"

namespace Bench {

uint32_t passNs = 2000;
std::vector<Write> writes;
std::vector<PinEdge> pins;
std::vector<Clock> clocks;
uint64_t mediumWrites = 0;

namespace {

int host = -1;
bool reading = true;
uint16_t sequence = 0;
std::deque<Received> inbox;
COBS::RX rx;

struct Script {
  bool armed = false;
  uint32_t rise = 0, fall = 0;
};
Script scripts[Board::CAMERA_COUNT];

std::array<uint16_t, 4> input[2]{}, output_[2]{};

void onPin(unsigned pin, uint8_t level) {
  for (unsigned cam = 0; cam < Board::CAMERA_COUNT; cam++) {
    if (pin != Board::camera[cam].trigger.number) continue;
    pins.push_back({Sim::nowUs(), pin, level});
    if (level != HIGH || !scripts[cam].armed) return;
    const unsigned strobe = Board::camera[cam].strobe.number;
    const uint8_t active = Board::STROBE_ACTIVE_LEVEL;
    Sim::scheduleEdge(Sim::nowUs() + scripts[cam].rise, strobe, active);
    Sim::scheduleEdge(Sim::nowUs() + scripts[cam].fall, strobe, !active);
    return;
  }
  if (pin == Board::enable.number) pins.push_back({Sim::nowUs(), pin, level});
}

void onPwm(unsigned pin, bool frequency, float value) {
  if (pin != Board::fclk.number) return;
  clocks.push_back({Sim::nowUs(), frequency, value,
                    Sim::pinLevel(Board::enable.number),
                    {output(0), output(1)}});
}

// AD5664R channels A, B, D, C carry x+, x-, y+, y-.
int channelIndex(unsigned ch) {
  return ch == 0 ? 0 : ch == 1 ? 1 : ch == 3 ? 2 : ch == 2 ? 3 : -1;
}

void onWord(uint8_t mask, const uint8_t *bytes, size_t) {
  const unsigned cmd = (bytes[0] >> 3) & 7, ch = bytes[0] & 7;
  const uint16_t value = uint16_t(bytes[1] << 8 | bytes[2]);
  const int index = channelIndex(ch);
  for (uint8_t lane = 0; lane < 2; lane++) {
    if (!(mask & (1u << lane))) continue;
    auto &in = input[lane];
    auto &out = output_[lane];
    if (cmd == 0 && index >= 0) in[index] = value;
    if (cmd == 2 && index >= 0) {
      in[index] = value;
      out = in;
      const int bias = Global::bias;
      const Dac::Point d{int16_t(out[0] - bias), int16_t(out[2] - bias)};
      CHECK(out[1] == bias - d.x && out[3] == bias - d.y);
      writes.push_back({Sim::nowUs(), lane, d});
    }
    if (cmd == 3 && ch == 7) in.fill(value), out.fill(value);
  }
}

void drain() {
  uint8_t buf[4096];
  ssize_t n;
  while ((n = ::read(host, buf, sizeof buf)) > 0)
    for (ssize_t i = 0; i < n; ++i)
      if (rx.recv(buf[i])) {
        RawPacket packet(rx.data(), rx.len());
        CHECK(packet.validate() != Protocol::INVALID);
        inbox.push_back({packet, Sim::nowUs()});
      }
}

} // namespace

void boot(uint64_t startUs) {
  int fds[2];
  CHECK(::socketpair(AF_UNIX, SOCK_STREAM, 0, fds) == 0);
  for (int fd : fds) {
    int size = 1 << 20;
    ::setsockopt(fd, SOL_SOCKET, SO_SNDBUF, &size, sizeof size);
    ::setsockopt(fd, SOL_SOCKET, SO_RCVBUF, &size, sizeof size);
    ::fcntl(fd, F_SETFL, O_NONBLOCK);
  }
  Sim::serialFd = fds[0];
  host = fds[1];
  Sim::setClock(startUs);
  Sim::onPinWrite = onPin;
  Sim::onDacWord = onWord;
  Sim::onPwm = onPwm;
  Sim::Medium::onWrite = [] {
    ++mediumWrites;
    CHECK(Safety::idle());
  };
  setup();
}

uint64_t now() { return Sim::nowUs(); }

void pass() {
  {
    Sim::Firmware firmware;
    loop();
  }
  Sim::advanceNs(passNs);
  if (reading) drain();
}

void hostReading(bool on) {
  reading = on;
  Sim::serialTxOpen = on;
}

void run(uint64_t us) {
  const uint64_t end = now() + us;
  while (now() < end) pass();
}

uint16_t send(Protocol::Method method, Protocol::Property property,
              const void *payload, size_t size, bool silent) {
  uint16_t seq = 0;
  if (!silent) {
    seq = ++sequence;
    if (!seq) seq = ++sequence;
  }
  RawPacket packet(method, property, seq);
  if (size) packet.setData(payload, size);
  COBS::TX tx;
  packet.finalize();
  CHECK(tx.encode(packet.bytes(), packet.size()));
  CHECK(::write(host, tx.data(), tx.size()) == ssize_t(tx.size()));
  return seq;
}

void sendBytes(const std::vector<uint8_t> &bytes) {
  CHECK(::write(host, bytes.data(), bytes.size()) == ssize_t(bytes.size()));
}

uint16_t get(Protocol::Property property) {
  return send(Protocol::GET, property, nullptr, 0);
}

RawPacket await(uint16_t seq, uint64_t maxUs) {
  const uint64_t end = now() + maxUs;
  while (true) {
    for (auto it = inbox.begin(); it != inbox.end(); ++it) {
      const auto method = Protocol::method(it->packet.header().header);
      if (method == Protocol::SYN || it->packet.header().sequence != seq)
        continue;
      RawPacket out = it->packet;
      inbox.erase(it);
      return out;
    }
    if (now() >= end) {
      std::fprintf(stderr, "no reply to seq %u\n", seq);
      for (auto &m : inbox)
        std::fprintf(stderr, "  inbox: header %02x seq %u size %zu %.*s\n",
                     m.packet.header().header, m.packet.header().sequence,
                     m.packet.size(), int(m.packet.size()),
                     (const char *)m.packet.data());
      std::exit(1);
    }
    pass();
  }
}

size_t discard() {
  const size_t n = inbox.size();
  inbox.clear();
  return n;
}

Status status(const RawPacket &reply) {
  const auto method = Protocol::method(reply.header().header);
  if (method == Protocol::ACK) return Status::Ok;
  CHECK(method == Protocol::REJ && reply.dataSize() >= 1);
  return Status(reply.data()[0]);
}

std::vector<Received> pushes(Protocol::Property property) {
  std::vector<Received> out;
  for (auto it = inbox.begin(); it != inbox.end();) {
    const auto header = it->packet.header().header;
    if (Protocol::method(header) == Protocol::SYN &&
        Protocol::property(header) == property) {
      out.push_back(*it);
      it = inbox.erase(it);
    } else
      ++it;
  }
  return out;
}

Packet::State state() {
  return as<Packet::State>(await(get(Protocol::STATE)));
}

Packet::EnableReply enable(bool on, Packet::Profile profile) {
  const Packet::Enable request{{}, uint8_t(on), uint8_t(profile)};
  auto reply = await(set(Protocol::ENABLE, request));
  if (status(reply) == Status::Throttled) {
    run(L::ENABLE_INTERVAL_US);
    reply = await(set(Protocol::ENABLE, request));
  }
  CHECK(status(reply) == Status::Ok);
  return as<Packet::EnableReply>(reply);
}

RawPacket segments(uint8_t lane, uint32_t first, uint64_t tStart,
                   const Segments &items) {
  Packet::SegmentsHeader head{lane, uint8_t(items.size()), first, tStart};
  RawPacket packet(Protocol::SET, Protocol::SEGMENTS, 0);
  Packet::Segments::deflate(head, items.data(), packet);
  return await(
      send(Protocol::SET, Protocol::SEGMENTS, packet.data(), packet.dataSize()));
}

RawPacket triggers(uint32_t first, const std::vector<Packet::Trigger> &items) {
  Packet::TriggersHeader head{uint8_t(items.size()), first};
  RawPacket packet(Protocol::SET, Protocol::TRIGGERS, 0);
  Packet::Triggers::deflate(head, items.data(), packet);
  return await(
      send(Protocol::SET, Protocol::TRIGGERS, packet.data(), packet.dataSize()));
}

RawPacket halt() {
  return await(send(Protocol::SET, Protocol::HALT, nullptr, 0));
}

Packet::Segment cubic(Dac::Point from, Dac::Point to, uint16_t duration,
                      float v0x, float v0y, float v1x, float v1y) {
  const float k = duration / 3.0f;
  auto r = [](float v) { return int16_t(std::lround(v)); };
  return {duration,
          r(from.x + v0x * k),
          r(from.y + v0y * k),
          r(to.x - v1x * k),
          r(to.y - v1y * k),
          to.x,
          to.y};
}

Packet::Segment hold(Dac::Point at, uint16_t duration) {
  return {duration, at.x, at.y, at.x, at.y, at.x, at.y};
}

Dac::Point output(uint8_t lane) {
  const int bias = Global::bias;
  return {int16_t(output_[lane][0] - bias), int16_t(output_[lane][2] - bias)};
}

void strobe(unsigned camera, uint32_t rise, uint32_t fall) {
  scripts[camera] = {true, rise, fall};
}

void strobeOff(unsigned camera) { scripts[camera].armed = false; }

} // namespace Bench
