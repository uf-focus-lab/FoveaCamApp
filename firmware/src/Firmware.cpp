// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include <Arduino.h>

#include <Protocol/Packet.h>
#include <Protocol/Protocol.h>

#include "Board.h"
#include "Capture.h"
#include "Dac.h"
#include "Firmware.h"
#include "Global.h"
#include "Safety.h"
#include "SerialService.h"
#include "Trajectory.h"
#include "Visit.h"

void setup() {
  Serial.begin(115200);
  // No SPI.begin(): the MEMS DAC buses are bit-banged GPIO (MEMS.cpp), and
  // LPSPI4 would claim pins 11/12 (MOSI2/SCLK2) and 13 (a camera line).
  Board::init();
  Board::fclk.freq(Protocol::Limits::LPF_HZ);
  Capture::init();
}

namespace {
void handle(const Protocol::RawPacket &packet);
}

void Firmware::tick() {
  Safety::tick();
  Dac::tick();
  Trajectory::tick();
  if (Dac::refusedWrite()) Safety::tick();
  Capture::tick();
}

bool Firmware::busy() { return Trajectory::running() || !Capture::idle(); }

bool Firmware::receive(Protocol::RawPacket &&raw) {
  const uint32_t began = TrajectoryTiming::cycles();
  const bool passive = SerialService::passiveQuery(raw);
  handle(raw);
  TrajectoryTiming::packetHandled(began);
  return passive || Visit::reserved();
}

void loop() {
  Global::time.update();
  Firmware::tick();
  SerialService::receive(
      Serial, COBS::rx,
      [](auto packet) {
        return Firmware::receive(Protocol::RawPacket(std::move(packet)));
      },
      SerialService::BOUNDED && Firmware::busy());
  TrajectoryTiming::serviceReport();
}

namespace {

using Protocol::RejectCode;

template <class PacketType> void get(const Protocol::RawPacket &packet) {
  const auto seq = packet.header().sequence;
  if (packet.dataSize() != 0)
    return PacketType::reject(seq, RejectCode::Malformed,
                              "GET takes no payload");
  PacketType::GET(seq);
}

template <class PacketType> void set(const Protocol::RawPacket &packet) {
  const auto seq = packet.header().sequence;
  if (!PacketType::validate(packet))
    return PacketType::reject(seq, RejectCode::Malformed,
                              "Invalid payload size");
  PacketType::SET(seq, PacketType::inflate(packet));
}

#define CASE_GET(P)                                                            \
  case Protocol::header(Protocol::GET, Packet::P::PROPERTY):                   \
    return get<Packet::P>(packet)

#define CASE_SET(P)                                                            \
  case Protocol::header(Protocol::SET, Packet::P::PROPERTY):                   \
    return set<Packet::P>(packet)

void handle(const Protocol::RawPacket &packet) {
  if (packet.size() < sizeof(Protocol::Header)) return;
  const auto &header = packet.header();
  switch (packet.validate()) {
    CASE_GET(System::Info);
    CASE_GET(System::Version);
    CASE_SET(System::Reset);
    CASE_GET(System::Enable);
    CASE_SET(System::Enable);
    CASE_GET(System::State);
    CASE_GET(System::Timestamp);
    CASE_GET(Config::Log);
    CASE_SET(Config::Log);
    CASE_GET(Config::LPF);
    CASE_SET(Config::LPF);
    CASE_GET(Config::Bias);
    CASE_SET(Config::Bias);
    CASE_SET(Command::Pose);
    CASE_SET(Command::Capture);
    CASE_SET(Command::Trajectory);
  case Protocol::INVALID:
    return Protocol::reject(header.sequence, Protocol::property(header.header),
                            RejectCode::Malformed,
                            "Invalid packet checksum or header");
  default:
    return Protocol::reject(header.sequence, Protocol::property(header.header),
                            RejectCode::Unknown, "Unknown packet type");
  }
}

} // namespace
