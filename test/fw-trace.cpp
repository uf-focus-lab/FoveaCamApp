// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Deterministic behaviour traces of the real firmware: setup() and loop() on a
// manual 10 µs clock, packets through the real serial service, scripted
// strobe edges. Each scenario prints protocol-independent lines (pin edges,
// committed DAC values, capture results, playback pushes and visit events),
// compared against test/fixtures/fw-traces/<scenario>.txt.
//   fw-trace            compare every scenario
//   fw-trace --write    regenerate the fixtures
#include "../firmware/include/Board.h"
#include "../firmware/include/Dac.h"
#include "../firmware/include/Firmware.h"
#include "../firmware/include/Global.h"
#include "../firmware/include/Safety.h"
#include "../firmware/include/Visit.h"
#include "fw-sim/sim.h"

#include <COBS/RX.h>
#include <COBS/TX.h>
#include <convert.h>

#include <algorithm>
#include <array>
#include <cassert>
#include <cstdio>
#include <cstring>
#include <fcntl.h>
#include <fstream>
#include <functional>
#include <iostream>
#include <sstream>
#include <string>
#include <sys/socket.h>
#include <unistd.h>
#include <vector>

namespace {
namespace Cmd = Packet::Command;
using Cmd::MirrorPosition;

constexpr uint64_t TICK_US = 10;
constexpr uint16_t BIAS = 29490; // 90 V
constexpr char CAM_NAME[] = {'C', 'L', 'R'};

int host = -1;
uint64_t now = 0, origin = 0;
std::ostringstream trace;
bool delayDisarm = false;
unsigned captureTimeouts = 0, triggerRises = 0;
uint64_t lastVisitRelease = 0;

struct Strobe {
  bool armed = false;
  uint32_t rise = 0, fall = 0;
};
Strobe strobes[3];
struct Edge {
  uint64_t at;
  unsigned cam;
  bool exposing;
};
std::vector<Edge> edges;

std::array<uint16_t, 4> dacIn[2]{}, dacOut[2]{}, logged[2]{};

void line(const std::string &text) {
  trace << "t=" << Global::time.now() - origin << ' ' << text << '\n';
}

MirrorPosition pose(int x, int y) {
  return {{uint16_t(BIAS + x), uint16_t(BIAS - x), uint16_t(BIAS + y),
           uint16_t(BIAS - y)}};
}

std::string str(const MirrorPosition &p) {
  char buf[64];
  std::snprintf(buf, sizeof buf, "[%u,%u,%u,%u]", p.ch[0], p.ch[1], p.ch[2],
                p.ch[3]);
  return buf;
}

std::string str(const std::array<uint16_t, 4> &p) {
  return str(MirrorPosition{{p[0], p[1], p[2], p[3]}});
}

std::string stamp(uint64_t mcu) {
  return mcu ? std::to_string(mcu - origin) : "0";
}

// ---- wire ------------------------------------------------------------------

void send(Protocol::RawPacket packet) {
  COBS::TX tx;
  if (!tx.encode(packet.finalize())) std::abort();
  if (::write(host, tx.data(), tx.size()) != ssize_t(tx.size())) std::abort();
}

template <typename T>
void send(Protocol::Method method, Protocol::Property property, uint16_t seq,
          const T &payload) {
  Protocol::RawPacket packet(method, property, seq);
  packet.setData(&payload, sizeof payload);
  send(std::move(packet));
}

void sendBytes(Protocol::Method method, Protocol::Property property,
               uint16_t seq, const std::vector<uint8_t> &payload) {
  Protocol::RawPacket packet(method, property, seq);
  if (!payload.empty()) packet.setData(payload.data(), payload.size());
  send(std::move(packet));
}

template <typename T> void append(std::vector<uint8_t> &out, const T &value) {
  const auto *bytes = reinterpret_cast<const uint8_t *>(&value);
  out.insert(out.end(), bytes, bytes + sizeof value);
}

void describe(const Protocol::RawPacket &packet);

COBS::RX rx;
void drain() {
  uint8_t buf[4096];
  ssize_t n;
  while ((n = ::read(host, buf, sizeof buf)) > 0)
    for (ssize_t i = 0; i < n; ++i)
      if (rx.recv(buf[i]) && rx.len() > 0)
        describe(Protocol::RawPacket(rx.get()));
}

// ---- the protocol under test
// -------------------------------------------------

namespace Wire {
uint16_t seq = 0;
uint16_t next() { return ++seq ? seq : ++seq; }

void enable(bool on) {
  send(Protocol::SET, Protocol::SYS_ENABLE, next(),
       Packet::System::Enable{{}, uint8_t(on)});
}
void bias(uint16_t code) {
  send(Protocol::SET, Protocol::CFG_BIAS, next(),
       Packet::Config::Bias{{}, code});
}

void pose(const MirrorPosition &left, const MirrorPosition &right,
          bool acknowledged) {
  send(Protocol::SET, Protocol::CMD_POSE, acknowledged ? next() : 0,
       Cmd::Pose{{}, left, right});
}
void capture(uint8_t cameras, uint32_t pulse, uint32_t settle) {
  send(Protocol::SET, Protocol::CMD_CAPTURE, next(),
       Cmd::Capture{{}, cameras, pulse, settle});
}
void trajectory(const std::vector<uint8_t> &payload) {
  sendBytes(Protocol::SET, Protocol::CMD_TRAJECTORY, next(), payload);
}
} // namespace Wire

void describe(const Protocol::RawPacket &packet) {
  const auto header = packet.validate();
  const auto method = Protocol::method(header);
  const auto property = Protocol::property(header);
  if (property == Protocol::LOG || header == Protocol::INVALID) return;
  if (method == Protocol::REJ) {
    if (property == Protocol::CMD_CAPTURE &&
        packet.data()[0] == uint8_t(Protocol::RejectCode::Timeout))
      ++captureTimeouts;
    line("reject " + convert<std::string>(property) + ' ' +
         std::string(reinterpret_cast<const char *>(packet.data() + 1),
                     packet.dataSize() - 1));
    return;
  }
  if (property == Protocol::SYS_STATE && method == Protocol::SYN) {
    const auto state = Packet::System::State::inflate(packet);
    line("disarm reason=" + std::to_string(state.lastDisarm) +
         " enabled=" + std::to_string(state.enabled) + " owner=" +
         std::to_string(state.owner) + " run=" + std::to_string(state.run));
    return;
  }
  if (property == Protocol::CMD_CAPTURE && method == Protocol::FIN) {
    Cmd::CaptureResult r;
    std::memcpy(&r, packet.data(), sizeof r);
    line("capture frame=" + std::to_string(r.frame_id) +
         " trigger=" + stamp(r.t_trigger) + " exposure=" + stamp(r.t_exposure) +
         " L=" + str(r.left) + " R=" + str(r.right));
    return;
  }
  if (property == Protocol::CMD_TRAJECTORY && method == Protocol::SYN) {
    if (packet.dataSize() == sizeof(Visit::Event)) {
      Visit::Event e;
      std::memcpy(&e, packet.data(), sizeof e);
      std::ostringstream out;
      out << "visit kind=" << unsigned(e.kind) << " visit=" << e.visit
          << " status=" << unsigned(e.status);
      if (e.kind == Visit::MARKER) {
        lastVisitRelease = e.release;
        out << " marker=" << unsigned(e.marker) << " frame=" << e.frameId
            << " trigger=" << stamp(e.trigger)
            << " release=" << stamp(e.release) << " L=" << stamp(e.eyes[0].rise)
            << '/' << stamp(e.eyes[0].fall) << " R=" << stamp(e.eyes[1].rise)
            << '/' << stamp(e.eyes[1].fall);
      }
      out << " pose=" << str(e.left) << str(e.right);
      line(out.str());
      return;
    }
    Cmd::TrajectoryFrame f;
    std::memcpy(&f, packet.data(), sizeof f);
    std::ostringstream out;
    out << "scan id=" << unsigned(f.id)
        << " marker=" << int(f.marker == f.NO_MARKER ? -1 : f.marker)
        << " cycle=" << f.cycle << " status=" << unsigned(f.status)
        << " frame=" << f.result.frame_id
        << " trigger=" << stamp(f.result.t_trigger)
        << " exposure=" << stamp(f.result.t_exposure)
        << " L=" << str(f.result.left) << " R=" << str(f.result.right);
    line(out.str());
  }
}

// ---- clock, strobes and DAC ------------------------------------------------

void step() {
  now += TICK_US;
  Sim::setManualClock(now);
  std::stable_sort(edges.begin(), edges.end(),
                   [](const Edge &a, const Edge &b) { return a.at < b.at; });
  while (!edges.empty() && edges.front().at <= now) {
    const Edge e = edges.front();
    edges.erase(edges.begin());
    const auto level =
        e.exposing ? Board::STROBE_ACTIVE_LEVEL : !Board::STROBE_ACTIVE_LEVEL;
    Sim::setInputPin(Board::camera[e.cam].strobe.number, level);
    Sim::fireIsr(Board::camera[e.cam].strobe.number);
  }
  loop();
  for (unsigned lane = 0; lane < 2; ++lane)
    if (dacOut[lane] != logged[lane]) {
      logged[0] = dacOut[0];
      logged[1] = dacOut[1];
      line("dac L=" + str(dacOut[0]) + " R=" + str(dacOut[1]));
      break;
    }
  drain();
}

void run(uint64_t us) {
  for (uint64_t end = now + us; now < end;) step();
}

void jump(uint64_t us) {
  now += us - TICK_US;
  step();
}

void strobe(unsigned cam, uint32_t rise, uint32_t fall) {
  strobes[cam] = {true, rise, fall};
}
void strobeOff(unsigned cam) { strobes[cam].armed = false; }

uint64_t mcuNow() { return Global::time.now(); }

} // namespace

namespace Sim {
void onPinWrite(unsigned pin, uint8_t level) {
  for (unsigned cam = 0; cam < Board::CAMERA_COUNT; ++cam) {
    if (pin != Board::camera[cam].trigger.number) continue;
    line(std::string("pin ") + CAM_NAME[cam] + ' ' + std::to_string(level));
    if (level == HIGH) ++triggerRises;
    if (level == HIGH && strobes[cam].armed) {
      edges.push_back({now + strobes[cam].rise, cam, true});
      edges.push_back({now + strobes[cam].fall, cam, false});
    }
  }
  if (pin == Board::enable.number) {
    line(std::string("enable ") + (level == Board::ENABLE ? "on" : "off"));
    if (level == Board::DISABLE && delayDisarm) {
      // The manual clock normally skips blocking hardware delays.
      now += 1000;
      Sim::setManualClock(now);
    }
  }
}

void onDacWord(uint8_t mask, const uint8_t *bytes, size_t) {
  const unsigned cmd = (bytes[0] >> 3) & 7, ch = bytes[0] & 7;
  const uint16_t value = uint16_t(bytes[1] << 8 | bytes[2]);
  // AD5664R channel A, B, D, C carry position channels 0..3.
  const int index = ch == 0 ? 0 : ch == 1 ? 1 : ch == 3 ? 2 : ch == 2 ? 3 : -1;
  for (unsigned lane = 0; lane < 2; ++lane) {
    if (!(mask & (1u << lane))) continue;
    auto &in = dacIn[lane];
    auto &out = dacOut[lane];
    if (cmd == 0 && index >= 0) in[index] = value;
    if (cmd == 2 && index >= 0) {
      in[index] = value;
      out = in;
    }
    if (cmd == 3) {
      if (ch == 7)
        in.fill(value), out.fill(value);
      else if (index >= 0)
        in[index] = out[index] = value;
    }
  }
}
} // namespace Sim

namespace {

// ---- scenarios
// ---------------------------------------------------------------

void begin() {
  for (auto &s : strobes) s = {};
  edges.clear();
  Wire::bias(BIAS);
  Wire::enable(true);
  run(200);
}

void captures() {
  begin();
  Wire::pose(pose(1000, -2000), pose(-1500, 500), true);
  run(200);
  strobe(1, 200, 800);
  strobe(2, 250, 900);
  Wire::capture(Cmd::CAM_L | Cmd::CAM_R, 1000, 0);
  run(2000);
  Wire::capture(Cmd::CAM_L | Cmd::CAM_R, 1000, 0);
  run(500);
  Wire::pose(pose(3000, 1000), pose(-500, -2500), false);
  run(2000);
  strobe(0, 100, 700);
  Wire::capture(Cmd::CAM_C | Cmd::CAM_L | Cmd::CAM_R, 800, 0);
  run(2000);
  strobeOff(1);
  Wire::capture(Cmd::CAM_L | Cmd::CAM_R, 1000, 0);
  run(8000);
  strobe(1, 200, 800);
  Wire::capture(Cmd::CAM_L | Cmd::CAM_R, 1000, 0);
  run(300);
  Wire::enable(false);
  run(500);
}

void settle() {
  begin();
  Wire::pose(pose(1000, 1000), pose(1000, 1000), true);
  run(200);
  strobe(1, 200, 800);
  strobe(2, 200, 800);
  Wire::pose(pose(2000, 2000), pose(2000, 2000), false);
  Wire::capture(Cmd::CAM_L | Cmd::CAM_R, 1000, 3000);
  run(6000);
  Wire::capture(Cmd::CAM_L | Cmd::CAM_R, 1000, 3000);
  run(6000);
  Wire::enable(false);
  run(200);
}

void selfTest() {
  for (auto &s : strobes) s = {};
  strobe(0, 100, 400);
  strobe(1, 100, 400);
  strobe(2, 100, 400);
  Wire::capture(Cmd::CAM_C | Cmd::CAM_L | Cmd::CAM_R, 500, 0);
  run(8000);
}

void moveTo() {
  begin();
  Wire::pose(pose(4000, -4000), pose(-4000, 4000), true);
  run(200);
  Wire::enable(false);
  run(200);
}

std::vector<uint8_t> trajectoryOp(uint8_t op, uint8_t id) { return {op, id}; }

void periodic() {
  begin();
  Wire::pose(pose(0, 0), pose(0, 0), true);
  run(200);
  run(200);
  strobe(1, 50, 250);
  strobe(2, 60, 260);
  using T = Cmd::Trajectory;
  std::vector<uint8_t> b;
  append(b, Cmd::TrajectoryBegin{T::BEGIN, 0, 2, 2000, T::LEFT_ONLY});
  Wire::trajectory(b);
  b.clear();
  append(b, Cmd::TrajectoryData{T::DATA, 0, 0, 2});
  append(b, Cmd::TrajectorySample{0, pose(0, 0), pose(0, 0)});
  append(b, Cmd::TrajectorySample{1000, pose(4000, -2000), pose(0, 0)});
  Wire::trajectory(b);
  b.clear();
  append(b, Cmd::TrajectoryMark{T::MARK, 0, 0, 500, Cmd::CAM_L, 300});
  Wire::trajectory(b);
  Wire::trajectory(trajectoryOp(T::COMMIT, 0));
  b.clear();
  append(b, Cmd::TrajectoryBegin{T::BEGIN_UNIFORM, 1, 4, 3000, T::RIGHT_ONLY});
  Wire::trajectory(b);
  b.clear();
  append(b, Cmd::TrajectoryData{T::DATA_UNIFORM, 1, 0, 4});
  for (int x : {0, 1500, 3000, 1500}) append(b, pose(x, -x));
  Wire::trajectory(b);
  b.clear();
  append(b, Cmd::TrajectoryMark{T::MARK, 1, 0, 1500, Cmd::CAM_R, 300});
  Wire::trajectory(b);
  Wire::trajectory(trajectoryOp(T::COMMIT, 1));
  run(300);
  const uint64_t start = mcuNow() + 1000;
  b.clear();
  append(b, Cmd::TrajectoryStart{T::START, 0, start, 3});
  Wire::trajectory(b);
  b.clear();
  append(b, Cmd::TrajectoryStart{T::START, 1, start, 0});
  Wire::trajectory(b);
  run(9000);
  Wire::trajectory(trajectoryOp(T::STOP, 1));
  run(500);
  Wire::trajectory(trajectoryOp(T::DELETE, 0));
  Wire::trajectory(trajectoryOp(T::DELETE, 1));
  run(200);
  Wire::enable(false);
  run(200);
}

struct VisitBuilder {
  uint32_t digest = 0x811c9dc5;
  void hash(const std::vector<uint8_t> &payload) {
    for (auto byte : payload) digest = (digest ^ byte) * 0x01000193u;
  }
  void send(const std::vector<uint8_t> &payload, bool hashed = true) {
    if (hashed) hash(payload);
    Wire::trajectory(payload);
  }
};

void visit(uint32_t id, uint32_t predecessor, uint64_t start, uint32_t duration,
           const MirrorPosition &from, const MirrorPosition &to,
           uint32_t markerAt, uint32_t runId = 1) {
  VisitBuilder v;
  std::vector<uint8_t> b;
  append(
      b,
      Visit::Begin{
          {Visit::BEGIN, runId, id}, predecessor, start, duration, 1000, 2, 1});
  v.send(b);
  b.clear();
  append(b, Visit::Data{{Visit::DATA, runId, id}, 0, 2});
  append(b, Cmd::TrajectorySample{0, from, from});
  append(b, Cmd::TrajectorySample{duration, to, to});
  v.send(b);
  b.clear();
  append(
      b,
      Visit::Mark{
          {Visit::MARK, runId, id}, 0, Cmd::CAM_L | Cmd::CAM_R, markerAt, 500});
  v.send(b);
  b.clear();
  append(b, Visit::Seal{{Visit::SEAL, runId, id}, v.digest});
  v.send(b, false);
  b.clear();
  append(b, Visit::Seal{{Visit::QUEUE_NEXT, runId, id}, v.digest});
  v.send(b, false);
}

void visits() {
  begin();
  const auto a = pose(0, 0), c = pose(5000, -3000);
  Wire::pose(a, a, true);
  run(200);
  run(200);
  strobe(1, 100, 400);
  strobe(2, 120, 420);
  const uint64_t start = mcuNow() + 3000;
  visit(1, 0, start, 4000, a, c, 1000);
  run(1000);
  visit(2, 1, start + 4000, 3000, c, a, 1000);
  run(9000);
  std::vector<uint8_t> stop{Visit::STOP};
  append(stop, uint32_t(1));
  Wire::trajectory(stop);
  run(300);
  Wire::enable(false);
  run(200);
}

void lease() {
  using namespace Protocol;
  begin();
  const auto target = pose(1400, -1700);
  Wire::pose(target, target, true);
  run(20);
  // No strobe: keep the pulse active until Safety drops all trigger lines.
  Wire::capture(Cmd::CAM_L, Limits::LEASE_US + 1000, 0);
  run(20);
  jump(Limits::LEASE_US - 500);
  assert(Safety::state().enabled &&
         Sim::pinLevel(Board::camera[1].trigger.number) == HIGH);
  Wire::pose(target, target, false);
  run(10);
  jump(600);
  assert(!Safety::state().enabled &&
         Safety::state().lastDisarm == ::Packet::System::LEASE);
  assert(Sim::pinLevel(Board::camera[1].trigger.number) == LOW);
  Wire::enable(false);
  run(10);
  assert(Safety::state().lastDisarm == ::Packet::System::LEASE);
}

void playbackSafety() {
  using namespace Protocol;
  using T = Cmd::Trajectory;
  begin();
  std::vector<uint8_t> upload;
  const auto safe = pose(4500, -2500);
  append(upload, Cmd::TrajectoryBegin{T::BEGIN_UNIFORM, 0, 1,
                                      Limits::LEASE_US + 1000, T::LEFT_ONLY});
  Wire::trajectory(upload);
  upload.clear();
  append(upload, Cmd::TrajectoryData{T::DATA_UNIFORM, 0, 0, 1});
  append(upload, Cmd::MirrorPosition{});
  Wire::trajectory(upload);
  Wire::trajectory(trajectoryOp(T::COMMIT, 0)); // reject invalid enabled upload
  upload.resize(sizeof(Cmd::TrajectoryData));
  append(upload, safe);
  Wire::trajectory(upload);
  Wire::trajectory(trajectoryOp(T::COMMIT, 0));
  upload.clear();
  append(upload, Cmd::TrajectoryStart{T::START, 0, 0, 0});
  Wire::trajectory(upload);
  run(20);
  assert(Safety::state().owner == ::Packet::System::PERIODIC);

  jump(Limits::LEASE_US - 100);
  send(Protocol::RawPacket(Protocol::GET, SYS_STATE, Wire::next()));
  run(20);
  jump(100);
  assert(Safety::state().enabled);
  Dac::drive({}, safe); // Inject a bad playback output at the sole write seam.
  assert(Dac::refusedWrite() && dacOut[0][0] == safe.ch[0]);
  run(10);
  assert(!Safety::state().enabled &&
         Safety::state().lastDisarm == ::Packet::System::ENVELOPE);
}

void expiredCaptures() {
  begin();
  const auto base = pose(0, 0), move = pose(100, 200);
  const auto timeoutsBefore = captureTimeouts, risesBefore = triggerRises;
  Wire::pose(move, move, true);
  Wire::capture(Cmd::CAM_L, 1000, 10000);
  Wire::capture(Cmd::CAM_R, 1000, 0);
  run(20);
  for (unsigned i = 0; i < 12; i++) {
    const auto &target = i % 2 ? move : base;
    Wire::pose(target, target, true);
    run(9500);
  }
  assert(captureTimeouts == timeoutsBefore + 2);
  run(10000);
  assert(triggerRises == risesBefore);
  // Only a fresh request may trigger once the poses settle.
  strobe(0, 100, 400);
  Wire::capture(Cmd::CAM_C, 500, 0);
  run(1000);
  assert(triggerRises == risesBefore + 1);
  Wire::enable(false);
  run(200);
}

void visitDisarm() {
  begin();
  const auto neutral = pose(0, 0);
  const auto start = mcuNow() + 1000;
  visit(1, 0, start, 4000, neutral, neutral, 500, 2);
  run(1600);
  assert(Sim::pinLevel(Board::camera[1].trigger.number) == HIGH);
  const auto release = mcuNow() + TICK_US;
  delayDisarm = true;
  Wire::enable(false);
  run(10);
  delayDisarm = false;
  assert(lastVisitRelease == release && mcuNow() == release + 1000);
}

const std::vector<std::pair<const char *, std::function<void()>>> SCENARIOS = {
    {"captures", captures},
    {"settle", settle},
    {"self-test", selfTest},
    {"move-to", moveTo},
    {"periodic", periodic},
    {"visits", visits},
    {"lease", lease},
    {"playback-safety", playbackSafety},
    {"expired-captures", expiredCaptures},
    {"visit-disarm", visitDisarm},
};

} // namespace

int main(int argc, char **argv) {
  const bool write = argc > 1 && std::strcmp(argv[1], "--write") == 0;
  int ends[2];
  if (::socketpair(AF_UNIX, SOCK_STREAM, 0, ends) != 0) return 1;
  host = ends[0];
  Sim::serialFd = ends[1];
  ::fcntl(host, F_SETFL, O_NONBLOCK);
  ::fcntl(ends[1], F_SETFL, O_NONBLOCK);
  now = 1'000'000;
  Sim::setManualClock(now);
  setup();
  Global::log_level = Packet::Config::Log::OFF;
  for (unsigned cam = 0; cam < Board::CAMERA_COUNT; ++cam) {
    Sim::setInputPin(Board::camera[cam].strobe.number,
                     !Board::STROBE_ACTIVE_LEVEL);
    Sim::fireIsr(Board::camera[cam].strobe.number);
  }
  run(100);
  int failures = 0;
  for (const auto &[name, scenario] : SCENARIOS) {
    trace.str("");
    origin = mcuNow();
    scenario();
    const std::string path = std::string("fixtures/fw-traces/") + name + ".txt";
    if (write) {
      std::ofstream(path) << trace.str();
      std::cout << "wrote " << path << '\n';
      continue;
    }
    std::ifstream file(path);
    std::stringstream expected;
    expected << file.rdbuf();
    if (expected.str() == trace.str()) {
      std::cout << name << ": OK\n";
      continue;
    }
    ++failures;
    std::cout << name << ": differs from " << path << "\n--- actual\n"
              << trace.str();
  }
  return failures ? 1 : 0;
}
