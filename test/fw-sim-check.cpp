// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------

// PTY integration test: the firmware on fovea-fw-sim, paced to the wall
// clock, over a real pty. The deterministic fw-* bench tests cover timing at
// exact ticks; this covers the wire end to end.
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
    packet.finalize();
    CHECK(tx.encode(packet.bytes(), packet.size()), "COBS encode");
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
        Protocol::RawPacket packet(rx.data(), rx.len());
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

using namespace Protocol;
using Protocol::Status;

constexpr uint16_t TEST_BIAS = 30000;

template <typename T>
RawPacket setPacket(Property property, Sequence seq, const T &value) {
  RawPacket packet(SET, property, seq);
  packet.setData(&value, sizeof(value));
  return packet;
}

RawPacket expect(Wire &wire, Method method, Property property, Sequence seq) {
  auto packet = wire.recv(5000, true);
  while (Protocol::method(packet.validate()) == SYN &&
         !(method == SYN && Protocol::property(packet.validate()) == property))
    packet = wire.recv(5000, true);
  CHECK(packet.validate() == Protocol::header(method, property),
        "response header");
  CHECK(packet.header().sequence == seq, "response sequence");
  return packet;
}

void expectReject(Wire &wire, Property property, Sequence seq, Status code) {
  const auto reply = expect(wire, REJ, property, seq);
  CHECK(reply.dataSize() >= 1 && reply.data()[0] == uint8_t(code),
        "typed reject");
}

template <typename T> T set(Wire &wire, Property property, const T &value) {
  const auto seq = wire.next();
  wire.send(setPacket(property, seq, value));
  const auto reply = expect(wire, ACK, property, seq);
  T out;
  CHECK(reply.dataSize() == sizeof out, "echo size");
  std::memcpy(&out, reply.data(), sizeof out);
  return out;
}

template <typename T> T get(Wire &wire, Property property) {
  const auto seq = wire.next();
  wire.send({GET, property, seq});
  return payloadAs<T>(expect(wire, ACK, property, seq));
}

template <class P, class Head, class Item>
RawPacket arrayPacket(Property property, Sequence seq, const Head &head,
                      const std::vector<Item> &items) {
  RawPacket packet(SET, property, seq);
  P::deflate(head, items.data(), packet);
  return packet;
}

::Packet::EnableReply enable(Wire &wire, bool on) {
  const auto seq = wire.next();
  wire.send(setPacket(ENABLE, seq, ::Packet::Enable{{}, uint8_t(on), 0}));
  return payloadAs<::Packet::EnableReply>(expect(wire, ACK, ENABLE, seq));
}

void wireChecks(Sim &sim, Wire &wire) {
  const auto version = get<::Packet::Version>(wire, VERSION);
  CHECK(version.major == 4 && version.minor == 4 && version.patch == 0,
        "exact 4.4.0 handshake");
  auto state = get<::Packet::State>(wire, STATE);
  CHECK(!state.enabled && state.bias == Limits::NEUTRAL_BIAS &&
            state.store_revision == 0,
        "safe boot state");
  set(wire, LOG_LEVEL, ::Packet::LogLevel{{}, ::Packet::LogLevel::OFF});

  for (auto property : {BIND, Property(0x0E)}) {
    const auto seq = wire.next();
    wire.send({GET, property, seq});
    expectReject(wire, property, seq, Status::Unknown);
  }
  auto seq = wire.next();
  wire.send({GET, STORE, seq});
  expectReject(wire, STORE, seq, Status::Malformed);
  seq = wire.next();
  RawPacket badRead(GET, STATE, seq);
  badRead.setData("X", 1);
  wire.send(std::move(badRead));
  expectReject(wire, STATE, seq, Status::Malformed);

  CHECK(set(wire, BIAS, ::Packet::Bias{{}, TEST_BIAS}).bias == TEST_BIAS, "bias echo");
  seq = wire.next();
  wire.send(setPacket(BIAS, seq, ::Packet::Bias{{}, 65000}));
  expectReject(wire, BIAS, seq, Status::Range);

  get<::Packet::State>(wire, STATE);
  seq = wire.next();
  wire.send(arrayPacket<::Packet::Segments>(
      SEGMENTS, seq, ::Packet::SegmentsHeader{0, 1, 0, 1'000'000'000},
      std::vector<::Packet::Segment>{{1000, 0, 0, 0, 0, 0, 0}}));
  expectReject(wire, SEGMENTS, seq, Status::Disabled);

  sim.pump();
  const auto start = sim.lines.size();
  const auto reply = enable(wire, true);
  CHECK(reply.enabled == 1, "enabled");
  sim.indexOf("pin 6 1", start);
  seq = wire.next();
  wire.send(setPacket(BIAS, seq, ::Packet::Bias{{}, TEST_BIAS}));
  expectReject(wire, BIAS, seq, Status::Busy);

  // A 20 ms move and back on L; a stereo exposure in the middle of it.
  sim.ctl("strobe L 100 600");
  sim.ctl("strobe R 150 650");
  state = get<::Packet::State>(wire, STATE);
  const uint64_t t0 = state.now + 50'000;
  const std::vector<::Packet::Segment> path = {
      {10'000, 0, 0, 1000, 500, 1000, 500},
      {10'000, 1000, 500, 0, 0, 0, 0}};
  seq = wire.next();
  wire.send(arrayPacket<::Packet::Segments>(
      SEGMENTS, seq, ::Packet::SegmentsHeader{0, 2, 0, t0}, path));
  const auto ack =
      payloadAs<::Packet::SegmentsAck>(expect(wire, ACK, SEGMENTS, seq));
  CHECK(ack.tail_seq == 2 && ack.playing_seq == 0, "segments queued");
  seq = wire.next();
  wire.send(arrayPacket<::Packet::Triggers>(
      TRIGGERS, seq, ::Packet::TriggersHeader{1, 0},
      std::vector<::Packet::Trigger>{
          {t0 + 5000, 300, uint8_t(::Packet::CAM_L | ::Packet::CAM_R)}}));
  const auto tack =
      payloadAs<::Packet::TriggersAck>(expect(wire, ACK, TRIGGERS, seq));
  CHECK(tack.tail_id == 1, "trigger queued");
  const auto exposure =
      payloadAs<::Packet::Exposure>(expect(wire, SYN, EXPOSURE, 0));
  CHECK(exposure.id == 0 && exposure.status == uint8_t(Status::Ok) &&
            exposure.t_trigger >= t0 + 5000 &&
            exposure.t_trigger <= t0 + 5000 + Limits::TRIGGER_TOLERANCE_US,
        "exposure fired on time");
  CHECK(exposure.eyes[0].strobe_rise >= exposure.t_trigger + 100 &&
            exposure.eyes[1].strobe_rise >= exposure.t_trigger + 150 &&
            exposure.eyes[0].x_rise > 0 && exposure.eyes[0].seq_at_rise == 0,
        "exposure latched the moving pose");
  sim.ctl("strobe L off");
  sim.ctl("strobe R off");
  while (get<::Packet::State>(wire, STATE).now < t0 + 25'000)
    ::usleep(2000);
  state = get<::Packet::State>(wire, STATE);
  CHECK(state.lanes[0].playing_seq == 2 && state.lanes[0].flags == 0,
        "path played to the end");

  const auto halted = wire.next();
  wire.send({SET, HALT, halted});
  expect(wire, ACK, HALT, halted);

  const auto beforeDisable = sim.lines.size();
  CHECK(enable(wire, false).enabled == 0, "disabled");
  const auto rail = sim.indexOf("pin 6 0", beforeDisable);
  sim.indexOf("pwm pin=10 duty=0", rail);
  state = get<::Packet::State>(wire, STATE);
  CHECK(!state.enabled &&
            state.disarm == uint8_t(::Packet::Disarm::Host),
        "host disarm recorded");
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
    sim.ctl("quit");
    int status;
    CHECK(::waitpid(sim.pid, &status, 0) == sim.pid, "wait for simulator");
    sim.pid = -1;
    CHECK(WIFEXITED(status) && WEXITSTATUS(status) == 0, "simulator exit");
    std::puts("protocol 4 over a pty: handshake, refusals, segments, "
              "exposure, halt, power sequencing: OK");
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
