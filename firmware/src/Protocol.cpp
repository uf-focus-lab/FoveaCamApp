// ------------------------------------------------------
// Copyright (c) 2025 Yuxuan Zhang, zhangyuxuan@ufl.edu
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include <Arduino.h>
#include <algorithm>
#include <core_pins.h>

#include <Protocol/Packet.h>
#include <Protocol/Version.h>

#include "Board.h"
#include "Capture.h"
#include "Dac.h"
#include "Global.h"
#include "MEMS.h"
#include "Safety.h"
#include "Trajectory.h"
#include "Visit.h"

void Protocol::push(Protocol::RawPacket &packet) {
  if (COBS::tx.encode(packet.finalize()))
    TrajectoryTiming::write(COBS::tx.data(), COBS::tx.size());
}

void Protocol::send(Protocol::RawPacket &packet) {
  // Silent poses can come from a native thread after the orchestrator stalls.
  if (packet.header().sequence == 0) return;
  if (Protocol::method(packet.header().header) == ACK) Safety::renew();
  push(packet);
}

void Protocol::reject(const Sequence &seq, Property p, RejectCode code,
                      const char *reason) {
  if (seq == 0) return;
  RawPacket packet{REJ, p, seq};
  const auto size =
      std::min(std::strlen(reason), COBS::MaxPacketSize - sizeof(Header) - 1);
  packet.resize(sizeof(Header) + 1 + size);
  packet.data()[0] = static_cast<uint8_t>(code);
  std::memcpy(packet.data() + 1, reason, size);
  send(packet);
}

using Protocol::RejectCode;

namespace {

template <class T, class Payload>
void acknowledge(Protocol::Sequence seq, const Payload &payload) {
  auto packet = T::Create::ACK(seq);
  T::deflate(payload, packet);
  Protocol::send(packet);
}

} // namespace

#define HANDLE_GET(T)                                                          \
  template <> void Packet::T::Prototype::GET(const Protocol::Sequence &seq)

#define HANDLE_SET(T)                                                          \
  template <>                                                                  \
  void Packet::T::Prototype::SET(const Protocol::Sequence &seq,                \
                                 Inflated payload)

HANDLE_GET(System::Info) {
  acknowledge<::Packet::System::Info>(seq, SYSTEM_INFO);
}

HANDLE_GET(System::Version) {
  acknowledge<Payload>(seq, Payload{{},
                                    Protocol::Version::Major,
                                    Protocol::Version::Minor,
                                    Protocol::Version::Patch});
}

HANDLE_GET(System::Enable) {
  acknowledge<Payload>(seq, Payload{{}, uint8_t(Global::system_enabled)});
}

HANDLE_SET(System::Enable) {
  if (payload.enable > 1)
    return reject(seq, RejectCode::Malformed, "Invalid enable flag");
  if (!payload.enable)
    Safety::disarm(Safety::Reason::HOST);
  else if (!Global::system_enabled) {
    // Establish bias and filter clock before raising the driver enable rail.
    MEMS::enable();
    Dac::reinit();
    Board::fclk.tone();
    delay(1);
    Board::enable.write(Board::ENABLE);
    Global::system_enabled = true;
  }
  acknowledge<Payload>(seq, payload);
}

HANDLE_SET(System::Reset) {
  if (payload.type == Payload::REBOOT) {
    Safety::disarm(Safety::Reason::REBOOT);
    acknowledge<Payload>(seq, payload);
    delay(100);
    _reboot_Teensyduino_();
    crash("Reboot failed");
  }
  if (payload.type != Payload::MEMS)
    return reject(seq, RejectCode::Unknown, "Unknown reset type");
  if (!Global::system_enabled)
    return reject(seq, RejectCode::Disabled, "Mirror drivers are disabled");
  if (::Trajectory::running())
    return reject(seq, RejectCode::Owned, "A playback owns the DAC");
  MEMS::enable();
  Dac::reinit();
  Dac::tick();
  acknowledge<Payload>(seq, payload);
}

HANDLE_GET(System::State) { acknowledge<Payload>(seq, Safety::state()); }

HANDLE_GET(System::Timestamp) {
  acknowledge<Payload>(seq, Payload{{}, Global::time.now()});
}

HANDLE_GET(Config::Log) {
  acknowledge<Payload>(seq, Payload{{}, Global::log_level});
}

HANDLE_SET(Config::Log) {
  if (payload.level > Payload::VERB)
    return reject(seq, RejectCode::Range, "Invalid log level");
  Global::log_level = payload.level;
  acknowledge<Payload>(seq, payload);
}

HANDLE_GET(Config::LPF) {
  acknowledge<Payload>(seq, Payload{{}, Protocol::Limits::LPF_HZ});
}

HANDLE_SET(Config::LPF) {
  if (Global::system_enabled)
    return reject(seq, RejectCode::Busy, "Disable to change the LPF");
  if (payload.frequency != Protocol::Limits::LPF_HZ)
    return reject(seq, RejectCode::Range,
                  "Only the 120 Hz mirror LPF is supported");
  acknowledge<Payload>(seq, payload);
}

HANDLE_GET(Config::Bias) {
  acknowledge<Payload>(seq, Payload{{}, Global::bias_voltage});
}

HANDLE_SET(Config::Bias) {
  if (Global::system_enabled)
    return reject(seq, RejectCode::Busy, "Disable to change the bias");
  if (!Capture::idle())
    return reject(seq, RejectCode::Busy, "Capture in progress");
  // The uint16 wire value is a DAC code spanning exactly the 0–200 V rails.
  if (payload.voltage != Global::bias_voltage) ::Trajectory::clear();
  Global::bias_voltage = payload.voltage;
  acknowledge<Payload>(seq, payload);
}

HANDLE_SET(Command::Pose) {
  if (::Visit::reserved())
    return reject(seq, RejectCode::Owned, "A visit owns the DAC");
  if (auto failure = Dac::setPose(payload.left, payload.right, seq != 0))
    return reject(seq, failure->code, failure->text);
  if (seq != 0) acknowledge<Payload>(seq, payload);
}

HANDLE_SET(Command::Capture) {
  if (seq == 0) return;
  ::Packet::Command::CaptureAccepted accepted{};
  if (auto failure = Capture::enqueue(seq, payload, accepted))
    return reject(seq, failure->code, failure->text);
  auto packet = Create::ACK(seq);
  packet.setData(&accepted, sizeof(accepted));
  send(packet);
}

void Packet::Command::Trajectory::SET(const Protocol::Sequence &seq,
                                      Inflated payload) {
  const uint8_t op = payload.op();
  if (op >= Visit::STATUS && op <= Visit::REUSE) {
    if (op != Visit::STATUS && op != Visit::STOP && !Global::system_enabled)
      return reject(seq, RejectCode::Disabled, "Mirror drivers are disabled");
    Visit::Status status{};
    if (auto failure = ::Visit::handle(payload, status))
      return reject(seq, failure->code, failure->text);
    auto packet = Create::ACK(seq);
    if (op == Visit::DATA || op == Visit::REUSE || op == Visit::MARK ||
        op == Visit::BEGIN)
      packet.setData(payload.data, sizeof(Visit::Key));
    else
      packet.setData(&status, sizeof(status));
    return send(packet);
  }

  const size_t header = headerSize(op);
  if (!header)
    return reject(seq, RejectCode::Unknown, "Unknown trajectory operation");
  const bool isData = op == DATA || op == DATA_UNIFORM;
  if (payload.size < header || (!isData && payload.size != header))
    return reject(seq, RejectCode::Malformed,
                  "Invalid trajectory payload size");
  if (::Visit::reserved())
    return reject(seq, RejectCode::Owned, "A visit owns the trajectory banks");

  using namespace ::Packet::Command;
  Outcome failure = nullptr;
  switch (op) {
  case BEGIN:
  case BEGIN_UNIFORM: {
    const auto p = payload.as<TrajectoryBegin>();
    failure = ::Trajectory::begin(p.id, p.sample_count, p.period, p.flags,
                                  op == BEGIN_UNIFORM);
    break;
  }
  case DATA:
  case DATA_UNIFORM: {
    const auto p = payload.as<TrajectoryData>();
    const size_t stride =
        op == DATA_UNIFORM ? sizeof(MirrorPosition) : sizeof(TrajectorySample);
    if (payload.size != header + p.count * stride)
      return reject(seq, RejectCode::Malformed,
                    "Invalid trajectory data length");
    failure = ::Trajectory::data(p.id, p.first_index, p.count,
                                 payload.data + header, op == DATA_UNIFORM);
    break;
  }
  case MARK: {
    const auto p = payload.as<TrajectoryMark>();
    failure =
        ::Trajectory::mark(p.id, p.marker, p.t_offset, p.cameras, p.pulse);
    break;
  }
  case TRIM: {
    const auto p = payload.as<TrajectoryTrim>();
    failure = ::Trajectory::trim(p.id, p.cycle, p.delay_ns);
    break;
  }
  case START: {
    const auto p = payload.as<TrajectoryStart>();
    failure = ::Trajectory::start(p.id, p.t_start, p.cycles);
    break;
  }
  default:
    failure = op == COMMIT ? ::Trajectory::commit(payload.id())
              : op == STOP ? ::Trajectory::stop(payload.id())
                           : ::Trajectory::remove(payload.id());
    break;
  }
  if (failure) return reject(seq, failure->code, failure->text);
  auto packet = Create::ACK(seq);
  packet.setData(payload.data, header);
  send(packet);
}
