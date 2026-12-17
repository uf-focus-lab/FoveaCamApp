// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------

// PTY integration test for the real firmware serial service. The manual-clock
// fw-trace, terminal-trajectory and rolling-trajectory tests cover playback
// timing at exact MCU ticks.
#include <cerrno>
#include <chrono>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fcntl.h>
#include <optional>
#include <poll.h>
#include <signal.h> // ::kill — leaks in via sys/wait.h on glibc, NOT on macOS
#include <stdexcept>
#include <string>
#include <sys/wait.h>
#include <termios.h>
#include <unistd.h>
#include <utility>
#include <vector>

#if defined(__APPLE__)
#include <mach-o/dyld.h> // _NSGetExecutablePath (sim binary lives beside us)
#endif

#include <COBS/RX.h>
#include <COBS/TX.h>
#include <Protocol/Packet.h>
#include <Protocol/Protocol.h>

using Clock = std::chrono::steady_clock;

#define CHECK(COND, MSG)                                                       \
  do {                                                                         \
    if (!(COND))                                                               \
      throw std::runtime_error(std::string("CHECK failed: ") + MSG + " (" +    \
                               #COND + ")");                                   \
  } while (0)

struct Sim {
  pid_t pid = -1;
  int in = -1;  // sim stdin (control channel)
  int out = -1; // sim stdout (control plane)
  std::string buf;
  std::vector<std::string> lines;

  void pump(int timeoutMs = 0) {
    pollfd p{out, POLLIN, 0};
    while (true) {
      const int r = ::poll(&p, 1, timeoutMs);
      if (r <= 0) return;
      char chunk[1024];
      const ssize_t n = ::read(out, chunk, sizeof(chunk));
      if (n <= 0) return;
      buf.append(chunk, size_t(n));
      size_t nl;
      while ((nl = buf.find('\n')) != std::string::npos) {
        lines.push_back(buf.substr(0, nl));
        buf.erase(0, nl + 1);
      }
      timeoutMs = 0; // drain whatever is immediately available, then return
    }
  }

  std::string waitLine(const std::string &prefix, int timeoutMs = 5000,
                       size_t from = 0) {
    const auto deadline = Clock::now() + std::chrono::milliseconds(timeoutMs);
    size_t scanned = from;
    while (true) {
      for (; scanned < lines.size(); scanned++)
        if (lines[scanned].rfind(prefix, 0) == 0) return lines[scanned];
      if (Clock::now() >= deadline)
        throw std::runtime_error("timed out waiting for sim line: " + prefix);
      pump(20);
    }
  }

  // Index of the first line at/after `from` that equals `line` exactly (after
  // pumping until it appears or the timeout passes).
  size_t indexOf(const std::string &line, size_t from = 0,
                 int timeoutMs = 5000) {
    const auto deadline = Clock::now() + std::chrono::milliseconds(timeoutMs);
    size_t scanned = from;
    while (true) {
      for (; scanned < lines.size(); scanned++)
        if (lines[scanned] == line) return scanned;
      if (Clock::now() >= deadline)
        throw std::runtime_error("timed out waiting for sim line: " + line);
      pump(20);
    }
  }

  void ctl(const std::string &cmd) {
    const size_t from = lines.size();
    const std::string msg = cmd + "\n";
    CHECK(::write(in, msg.data(), msg.size()) == ssize_t(msg.size()),
          "control write");
    waitLine("ok " + cmd, 5000, from);
  }
};

static std::string selfDir() {
  char path[4096] = {0};
#if defined(__APPLE__)
  uint32_t size = sizeof(path);
  if (_NSGetExecutablePath(path, &size) != 0)
    throw std::runtime_error("_NSGetExecutablePath failed");
#else
  const ssize_t n = ::readlink("/proc/self/exe", path, sizeof(path) - 1);
  if (n <= 0) throw std::runtime_error("readlink /proc/self/exe failed");
  path[n] = 0;
#endif
  std::string s(path);
  const auto slash = s.rfind('/');
  return slash == std::string::npos ? "." : s.substr(0, slash);
}

static Sim spawnSim() {
  const char *simExecutable = std::getenv("FOVEA_FW_SIM_EXECUTABLE");
  const std::string bin =
      simExecutable ? simExecutable : selfDir() + "/fovea-fw-sim";
  int inPipe[2], outPipe[2];
  CHECK(::pipe(inPipe) == 0 && ::pipe(outPipe) == 0, "pipe");
  const pid_t pid = ::fork();
  CHECK(pid >= 0, "fork");
  if (pid == 0) {
    ::dup2(inPipe[0], STDIN_FILENO);
    ::dup2(outPipe[1], STDOUT_FILENO);
    ::close(inPipe[0]);
    ::close(inPipe[1]);
    ::close(outPipe[0]);
    ::close(outPipe[1]);
    const char *argv[] = {bin.c_str(), "--loop-us", "50", nullptr};
    ::execv(bin.c_str(), const_cast<char *const *>(argv));
    std::perror("execv fovea-fw-sim");
    ::_exit(127);
  }
  ::close(inPipe[0]);
  ::close(outPipe[1]);
  Sim sim;
  sim.pid = pid;
  sim.in = inPipe[1];
  sim.out = outPipe[0];
  return sim;
}

struct Wire {
  int fd = -1;
  COBS::TX tx;
  COBS::RX rx;
  uint16_t seq = 0;
  Sim *sim = nullptr;

  uint16_t next() { return ++seq == 0 ? ++seq : seq; }

  void send(Protocol::RawPacket &&packet) {
    CHECK(tx.encode(packet.finalize()), "COBS encode");
    size_t off = 0;
    while (off < tx.size()) {
      const ssize_t n = ::write(fd, tx.data() + off, tx.size() - off);
      if (n > 0) {
        off += size_t(n);
        continue;
      }
      if (n < 0 && (errno == EAGAIN || errno == EINTR)) {
        pollfd p{fd, POLLOUT, 0};
        ::poll(&p, 1, 100);
        continue;
      }
      throw std::runtime_error("pty write failed");
    }
  }

  Protocol::RawPacket recv(int timeoutMs = 5000, bool keepSyn = false) {
    auto packet = tryRecv(timeoutMs, keepSyn);
    if (!packet)
      throw std::runtime_error("timed out waiting for a response packet");
    return std::move(*packet);
  }

  std::optional<Protocol::RawPacket> tryRecv(int timeoutMs, bool keepSyn) {
    const auto deadline = Clock::now() + std::chrono::milliseconds(timeoutMs);
    while (true) {
      uint8_t byte;
      const ssize_t n = ::read(fd, &byte, 1);
      if (n == 1) {
        if (!rx.recv(byte)) continue;
        Protocol::RawPacket packet(rx.get());
        const auto header = packet.validate();
        CHECK(header != Protocol::INVALID, "checksum-valid packet");
        if (!keepSyn && Protocol::method(header) == Protocol::SYN) continue;
        if (Protocol::property(header) == Protocol::LOG) continue;
        return packet;
      }
      if (Clock::now() >= deadline) return std::nullopt;
      if (sim) sim->pump(0);
      pollfd p{fd, POLLIN, 0};
      ::poll(&p, 1, sim ? 2 : 20);
    }
  }

  /** True iff NO frame arrives within `windowMs` (seq=0 silence probe). */
  bool silent(int windowMs) { return !tryRecv(windowMs, true); }
};

template <typename T> static T payloadAs(const Protocol::RawPacket &packet) {
  CHECK(packet.dataSize() == sizeof(T), "payload size");
  T out;
  std::memcpy(&out, packet.data(), sizeof(T));
  return out;
}

namespace Cmd = Packet::Command;
namespace Sys = Packet::System;
namespace Cfg = Packet::Config;
using namespace Protocol;

constexpr uint16_t BIAS = 30000;
constexpr uint8_t STEREO = Cmd::CAM_L | Cmd::CAM_R;
constexpr uint8_t ALL_CAMERAS = Cmd::CAM_C | STEREO;

template <typename T>
RawPacket setPacket(Property property, Sequence seq, const T &value) {
  RawPacket packet(SET, property, seq);
  packet.setData(&value, sizeof(value));
  return packet;
}

RawPacket expect(Wire &wire, Method method, Property property, Sequence seq) {
  auto packet = wire.recv(5000, true);
  CHECK(packet.validate() == Protocol::header(method, property),
        "response header");
  CHECK(packet.header().sequence == seq, "response sequence");
  return packet;
}

std::string expectReject(Wire &wire, Property property, Sequence seq,
                         RejectCode code) {
  const auto reply = expect(wire, REJ, property, seq);
  CHECK(reply.dataSize() > 1 && reply.data()[0] == uint8_t(code),
        "typed reject");
  return {reinterpret_cast<const char *>(reply.data() + 1),
          reply.dataSize() - 1};
}

template <typename T> void set(Wire &wire, Property property, const T &value) {
  const auto seq = wire.next();
  wire.send(setPacket(property, seq, value));
  (void)expect(wire, ACK, property, seq);
}

template <typename T> T get(Wire &wire, Property property) {
  const auto seq = wire.next();
  wire.send({GET, property, seq});
  return payloadAs<T>(expect(wire, ACK, property, seq));
}

Cmd::MirrorPosition pose(int x, int y) {
  return {{uint16_t(BIAS + x), uint16_t(BIAS - x), uint16_t(BIAS + y),
           uint16_t(BIAS - y)}};
}

Sequence capture(Wire &wire, uint8_t cameras, uint32_t pulse,
                 uint32_t settle = 0) {
  const auto seq = wire.next();
  wire.send(
      setPacket(CMD_CAPTURE, seq, Cmd::Capture{{}, cameras, pulse, settle}));
  return seq;
}

void wireChecks(Sim &sim, Wire &wire) {
  const auto version = get<Sys::Version>(wire, SYS_VERSION);
  CHECK(version.major == 3 && version.minor == 0 && version.patch == 1,
        "exact v3 handshake");
  CHECK(get<Cfg::Bias>(wire, CFG_BIAS).voltage == Limits::NEUTRAL_BIAS,
        "safe boot bias");
  CHECK(get<Sys::State>(wire, SYS_STATE).enabled == 0, "boot disabled");
  set(wire, CFG_LOG, Cfg::Log{{}, Cfg::Log::OFF});

  auto seq = wire.next();
  wire.send({GET, Property(0x0b), seq});
  expectReject(wire, Property(0x0b), seq, RejectCode::Unknown);
  seq = wire.next();
  wire.send(setPacket(SYS_TIMESTAMP, seq, Sys::Timestamp{{}, 0}));
  expectReject(wire, SYS_TIMESTAMP, seq, RejectCode::Unknown);
  seq = wire.next();
  wire.send(setPacket(SYS_VERSION, seq, uint8_t(0)));
  expectReject(wire, SYS_VERSION, seq, RejectCode::Unknown);
  seq = wire.next();
  RawPacket badRead(GET, SYS_STATE, seq);
  badRead.setData("X", 1);
  wire.send(std::move(badRead));
  expectReject(wire, SYS_STATE, seq, RejectCode::Malformed);

  set(wire, CFG_BIAS, Cfg::Bias{{}, BIAS});
  set(wire, CFG_LPF, Cfg::LPF{{}, Limits::LPF_HZ});
  seq = wire.next();
  wire.send(setPacket(CFG_LPF, seq, Cfg::LPF{{}, 250}));
  expectReject(wire, CFG_LPF, seq, RejectCode::Range);
  seq = wire.next();
  wire.send(setPacket(CMD_POSE, seq, Cmd::Pose{{}, pose(0, 0), pose(0, 0)}));
  expectReject(wire, CMD_POSE, seq, RejectCode::Disabled);

  sim.ctl("strobe C 150 400");
  const auto offCapture = capture(wire, Cmd::CAM_C, 1000);
  CHECK(payloadAs<Cmd::CaptureAccepted>(
            expect(wire, ACK, CMD_CAPTURE, offCapture))
                .queue_position == 0,
        "capture queued while disabled");
  const auto selfTest =
      payloadAs<Cmd::CaptureResult>(expect(wire, FIN, CMD_CAPTURE, offCapture));
  CHECK(selfTest.t_trigger < selfTest.t_exposure && selfTest.frame_id == 1,
        "disabled capture strobe");

  sim.pump();
  const auto start = sim.lines.size();
  set(wire, SYS_ENABLE, Sys::Enable{{}, 1});
  auto line = start;
  for (const char *word : {"280001", "380001", "20000F", "300000", "1F7530"})
    line = sim.indexOf(std::string("dac cs=LR ") + word, line) + 1;
  line = sim.indexOf("pwm pin=10 duty=128", line);
  sim.indexOf("pin 6 1", line);
  seq = wire.next();
  wire.send(setPacket(CFG_BIAS, seq, Cfg::Bias{{}, BIAS}));
  expectReject(wire, CFG_BIAS, seq, RejectCode::Busy);

  const auto left = pose(400, -500), right = pose(-600, 700);
  set(wire, CMD_POSE, Cmd::Pose{{}, left, right});
  seq = wire.next();
  wire.send(setPacket(CMD_POSE, seq, Cmd::Pose{{}, {}, right}));
  expectReject(wire, CMD_POSE, seq, RejectCode::Range);
  seq = capture(wire, 0, 1000);
  expectReject(wire, CMD_CAPTURE, seq, RejectCode::Malformed);
  seq = capture(wire, STEREO, 0);
  expectReject(wire, CMD_CAPTURE, seq, RejectCode::Range);

  wire.send(setPacket(CMD_POSE, 0, Cmd::Pose{{}, pose(0, 0), pose(0, 0)}));
  wire.send(setPacket(CMD_POSE, 0, Cmd::Pose{{}, left, right}));
  CHECK(wire.silent(10), "sequence-zero pose writes are silent");
  sim.ctl("strobe L 450 1200");
  sim.ctl("strobe R 600 1400");
  seq = capture(wire, ALL_CAMERAS, 2400);
  expect(wire, ACK, CMD_CAPTURE, seq);
  auto frame =
      payloadAs<Cmd::CaptureResult>(expect(wire, FIN, CMD_CAPTURE, seq));
  CHECK(frame.t_trigger < frame.t_exposure && frame.frame_id == 2 &&
            std::memcmp(&frame.left, &left, sizeof(left)) == 0 &&
            std::memcmp(&frame.right, &right, sizeof(right)) == 0,
        "capture sequence, timestamps and committed voltages");

  sim.ctl("polarity L high");
  seq = capture(wire, Cmd::CAM_L, 2000);
  expect(wire, ACK, CMD_CAPTURE, seq);
  CHECK(
      expectReject(wire, CMD_CAPTURE, seq, RejectCode::Timeout).find("stuck") !=
          std::string::npos,
      "wrong strobe polarity diagnostic");
  sim.ctl("polarity L low");

  sim.ctl("strobe L off");
  sim.ctl("strobe R off");
  seq = capture(wire, STEREO, 250000);
  expect(wire, ACK, CMD_CAPTURE, seq);
  uint16_t queries[8];
  for (auto &query : queries) {
    query = wire.next();
    wire.send({GET, SYS_TIMESTAMP, query});
  }
  uint64_t last = 0;
  for (const auto query : queries) {
    const auto now =
        payloadAs<Sys::Timestamp>(expect(wire, ACK, SYS_TIMESTAMP, query))
            .microseconds;
    CHECK(now >= last, "pipelined timestamps during active capture");
    last = now;
  }
  const auto disable = wire.next();
  const auto beforeDisable = sim.lines.size();
  wire.send(setPacket(SYS_ENABLE, disable, Sys::Enable{{}, 0}));
  expectReject(wire, CMD_CAPTURE, seq, RejectCode::Disabled);
  expect(wire, ACK, SYS_ENABLE, disable);
  const auto rail = sim.indexOf("pin 6 0", beforeDisable);
  const auto bias = sim.indexOf("dac cs=LR 1F7530", rail);
  sim.indexOf("pwm pin=10 duty=0", bias);
  const auto disabled = get<Sys::State>(wire, SYS_STATE);
  CHECK(!disabled.enabled && disabled.owner == Sys::POSE && !disabled.run &&
            disabled.lastDisarm == Sys::HOST,
        "disarm state after acknowledgement");
}

int main() {
  Sim sim = spawnSim();
  Wire wire;
  wire.sim = &sim;
  int rc = 1;
  try {
    const auto pty = sim.waitLine("pty ").substr(4);
    wire.fd = ::open(pty.c_str(), O_RDWR | O_NOCTTY | O_NONBLOCK);
    CHECK(wire.fd >= 0, "open simulator PTY");
    termios tty{};
    CHECK(::tcgetattr(wire.fd, &tty) == 0, "read terminal mode");
    ::cfmakeraw(&tty);
    CHECK(::tcsetattr(wire.fd, TCSANOW, &tty) == 0, "set raw terminal mode");

    wireChecks(sim, wire);
    const auto beforeEnable = sim.lines.size();
    set(wire, SYS_ENABLE, Sys::Enable{{}, 1});
    const auto lastEnable = sim.indexOf("pin 6 1", beforeEnable);
    const auto seq = wire.next();
    wire.send(setPacket(SYS_RESET, seq, Sys::Reset{{}, Sys::Reset::REBOOT}));
    const auto reboot = payloadAs<Sys::State>(expect(wire, SYN, SYS_STATE, 0));
    CHECK(!reboot.enabled && reboot.lastDisarm == Sys::REBOOT,
          "disarmed before reboot");
    expect(wire, ACK, SYS_RESET, seq);
    const auto off = sim.indexOf("pin 6 0", lastEnable);
    sim.indexOf("reboot", off);
    int status;
    CHECK(::waitpid(sim.pid, &status, 0) == sim.pid, "wait for simulator");
    sim.pid = -1;
    CHECK(WIFEXITED(status) && WEXITSTATUS(status) == 0, "simulator exit");
    std::puts(
        "Protocol 3 PTY, typed replies, power sequencing and pipelining: OK");
    rc = 0;
  } catch (const std::exception &e) {
    std::fprintf(stderr, "%s\n", e.what());
  }
  if (wire.fd >= 0) ::close(wire.fd);
  if (sim.pid > 0) {
    ::kill(sim.pid, SIGKILL);
    ::waitpid(sim.pid, nullptr, 0);
  }
  ::close(sim.in);
  ::close(sim.out);
  return rc;
}
