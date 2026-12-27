// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// fovea-fw-sim: the real firmware (setup(), loop() and the playback tick)
// behind the host HAL, on a pty. Prints `pty <slave-path>` first; a host
// Device opens the slave.
//
// The controller clock is simulated (hal.cpp) and paced to the wall clock:
// between two wall-clock bursts the simulator runs loop passes of PASS_NS
// each until simulated time catches up, dispatching the tick timer and the
// strobe interrupts at their exact simulated times. A slow host makes the
// simulated clock lag the wall clock but never makes a tick late.
//
// Control channel (stdin, one command per line, each accepted line echoed as
// `ok <line>`, a rejected one as `err <line>`). <cam> is C, L or R
// (Board::camera[0], [1], [2]):
//   strobe <cam> <rise_us> <fall_us> [jitter_us]   on each rise of the
//       camera's trigger line, assert its strobe line at +rise_us and release
//       it at +fall_us (± jitter, deterministic PRNG)
//   strobe <cam> off                               no strobe (timeout tests)
//   polarity <cam> <high|low>                      level the strobe asserts;
//       default Board::STROBE_ACTIVE_LEVEL. Re-drives the released level now
//   read <cam>                                     emit `level <cam> <level>`
//   behind                                         emit `behind <worst> <mean>
//       <withheld>`: µs the simulated clock was behind the wall clock since last
//       asked, and the most the system withheld the processor from one burst,
//       this process's own work not counted
//   quit                                           exit 0
//
// Options: --loop-us <n>         wall-clock sleep between bursts (default 50)
//          --rx-interval-us <n>  take host bytes from the pty at most once per
//                                n wall-clock µs, like a USB polling interval
//          --no-dac              omit the `dac` lines
//          --persist <file>      keep the store image (and the chip state)
//                                in <file> across runs, like a power cycle
//
// stdout: `pty <path>`, `pin <num> <level>` (enable rail and trigger lines),
// `dac cs=<L|R|LR> <hex word>` (decoded MEMS bus words), `pwm ...` (filter
// clock), `level <cam> <level>`, `behind ...`, `ok/err <line>`, `bye`.

#include <algorithm>
#include <cerrno>
#include <chrono>
#include <csignal>
#include <cstdlib>
#include <cstring>
#include <ctime>
#include <fcntl.h>
#include <random>
#include <string>
#include <thread>
#include <unistd.h>

#if defined(__APPLE__)
#include <util.h>
#else
#include <pty.h>
#endif
#include <termios.h>

#include <Arduino.h>

#include "Board.h"
#include "Firmware.h"
#include "Platform.h"

#include "sim.h"

namespace {

constexpr uint64_t PASS_NS = 5000;
// Longest burst before the control channel is polled again.
constexpr unsigned PASSES_PER_BURST = 4000;

struct StrobeConfig {
  bool armed = false;
  uint32_t riseUs = 500;
  uint32_t fallUs = 2500;
  uint32_t jitterUs = 0;
  // A trigger within readoutUs of the previous fall is ignored.
  uint32_t readoutUs = 0;
  uint64_t busyUntilUs = 0;
  uint8_t activeLevel = Board::STROBE_ACTIVE_LEVEL;
  uint8_t releasedLevel() const { return activeLevel == HIGH ? LOW : HIGH; }
};

constexpr unsigned CAMS = Board::CAMERA_COUNT;
constexpr char CAM_NAME[] = {'C', 'L', 'R'};
static_assert(sizeof(CAM_NAME) == CAMS, "one control name per Board::camera");
StrobeConfig strobes[CAMS];
std::mt19937 rng(42);

bool running = true;
uint64_t loopUs = 50;
uint64_t rxIntervalUs = 0;
bool dacLines = true;

int64_t jitter(uint32_t magnitude) {
  if (magnitude == 0) return 0;
  std::uniform_int_distribution<int64_t> d(-int64_t(magnitude),
                                           int64_t(magnitude));
  return d(rng);
}

int camIndex(char name) {
  for (unsigned i = 0; i < CAMS; i++)
    if (CAM_NAME[i] == name) return int(i);
  return -1;
}

void driveIdle(unsigned cam) {
  Sim::scheduleEdge(Sim::nowUs(), Board::camera[cam].strobe.number,
                    strobes[cam].releasedLevel());
}

void scheduleStrobes(unsigned cam) {
  auto &cfg = strobes[cam];
  if (!cfg.armed) return;
  const unsigned pin = Board::camera[cam].strobe.number;
  const uint64_t now = Sim::nowUs();
  if (now < cfg.busyUntilUs) return;
  int64_t rise = int64_t(cfg.riseUs) + jitter(cfg.jitterUs);
  int64_t fall = int64_t(cfg.fallUs) + jitter(cfg.jitterUs);
  if (rise < 0) rise = 0;
  if (fall <= rise) fall = rise + 1;
  Sim::scheduleEdge(now + uint64_t(rise), pin, cfg.activeLevel);
  Sim::scheduleEdge(now + uint64_t(fall), pin, cfg.releasedLevel());
  cfg.busyUntilUs = now + uint64_t(fall) + cfg.readoutUs;
}

void onPin(unsigned pin, uint8_t level) {
  const bool trigger = pin == Board::camera[0].trigger.number ||
                       pin == Board::camera[1].trigger.number ||
                       pin == Board::camera[2].trigger.number;
  if (pin == Board::enable.number || trigger)
    Sim::emit("pin %u %u", pin, unsigned(level));
  if (level == HIGH)
    for (unsigned i = 0; i < CAMS; i++)
      if (pin == Board::camera[i].trigger.number) scheduleStrobes(i);
}

void onWord(uint8_t csMask, const uint8_t *bytes, size_t len) {
  if (!dacLines) return;
  static const char *CS[] = {"-", "L", "R", "LR"};
  char hex[2 * 8 + 1] = {0};
  for (size_t i = 0; i < len && i < 8; i++)
    std::snprintf(hex + 2 * i, 3, "%02X", bytes[i]);
  Sim::emit("dac cs=%s %s", CS[csMask & 3], hex);
}

// How far the simulated clock was behind the wall clock at each burst.
struct {
  uint64_t worst = 0, sum = 0, n = 0, withheld = 0;
} behind;

uint64_t cpuUs() {
  timespec t;
  clock_gettime(CLOCK_THREAD_CPUTIME_ID, &t);
  return uint64_t(t.tv_sec) * 1000000 + uint64_t(t.tv_nsec) / 1000;
}

std::string controlBuf;

void handleControlLine(const std::string &line) {
  if (line.empty()) return;
  if (line == "quit") {
    running = false;
    Sim::emit("ok %s", line.c_str());
    return;
  }
  if (line == "behind") {
    Sim::emit("behind %llu %llu %llu", (unsigned long long)behind.worst,
              (unsigned long long)(behind.n ? behind.sum / behind.n : 0),
              (unsigned long long)behind.withheld);
    behind = {};
    Sim::emit("ok %s", line.c_str());
    return;
  }
  unsigned rise = 0, fall = 0, jit = 0;
  char cam = 0;
  char word[8] = {0};
  if (std::sscanf(line.c_str(), "strobe %c %u %u %u", &cam, &rise, &fall,
                  &jit) >= 3 &&
      camIndex(cam) >= 0) {
    auto &cfg = strobes[camIndex(cam)];
    cfg.armed = true;
    cfg.riseUs = rise;
    cfg.fallUs = fall;
    cfg.jitterUs = jit;
    Sim::emit("ok %s", line.c_str());
    return;
  }
  unsigned readout = 0;
  if (std::sscanf(line.c_str(), "readout %c %u", &cam, &readout) == 2 && camIndex(cam) >= 0) {
    strobes[camIndex(cam)].readoutUs = readout;
    Sim::emit("ok %s", line.c_str());
    return;
  }
  if (std::sscanf(line.c_str(), "strobe %c %7s", &cam, word) == 2 &&
      camIndex(cam) >= 0 && std::strcmp(word, "off") == 0) {
    strobes[camIndex(cam)].armed = false;
    Sim::emit("ok %s", line.c_str());
    return;
  }
  if (std::sscanf(line.c_str(), "polarity %c %7s", &cam, word) == 2 &&
      camIndex(cam) >= 0 &&
      (std::strcmp(word, "low") == 0 || std::strcmp(word, "high") == 0)) {
    const unsigned i = unsigned(camIndex(cam));
    strobes[i].activeLevel = std::strcmp(word, "low") == 0 ? LOW : HIGH;
    driveIdle(i);
    Sim::emit("ok %s", line.c_str());
    return;
  }
  if (std::sscanf(line.c_str(), "read %c", &cam) == 1 && camIndex(cam) >= 0) {
    const unsigned pin = Board::camera[camIndex(cam)].strobe.number;
    Sim::emit("level %c %u", cam, unsigned(Sim::pinLevel(pin)));
    Sim::emit("ok %s", line.c_str());
    return;
  }
  Sim::emit("err %s", line.c_str());
}

void pumpControl() {
  char buf[512];
  for (;;) {
    const ssize_t n = ::read(STDIN_FILENO, buf, sizeof(buf));
    if (n > 0) {
      controlBuf.append(buf, size_t(n));
      continue;
    }
    if (n == 0) {
      running = false; // driver went away — never orphan the sim
      return;
    }
    break;
  }
  size_t nl;
  while ((nl = controlBuf.find('\n')) != std::string::npos) {
    std::string line = controlBuf.substr(0, nl);
    controlBuf.erase(0, nl + 1);
    if (!line.empty() && line.back() == '\r') line.pop_back();
    handleControlLine(line);
  }
}

} // namespace

int main(int argc, char **argv) {
  for (int i = 1; i < argc; i++) {
    if (std::strcmp(argv[i], "--loop-us") == 0 && i + 1 < argc) {
      loopUs = std::strtoull(argv[++i], nullptr, 10);
    } else if (std::strcmp(argv[i], "--rx-interval-us") == 0 && i + 1 < argc) {
      rxIntervalUs = std::strtoull(argv[++i], nullptr, 10);
    } else if (std::strcmp(argv[i], "--no-dac") == 0) {
      dacLines = false;
    } else if (std::strcmp(argv[i], "--persist") == 0 && i + 1 < argc) {
      Sim::persist(argv[++i]);
    } else {
      std::fprintf(stderr,
                   "usage: %s [--loop-us <n>] [--rx-interval-us <n>] "
                   "[--no-dac] [--persist <file>]\n",
                   argv[0]);
      return 2;
    }
  }

  ::signal(SIGPIPE, SIG_IGN);

  // Raw from birth: termios echo/ONLCR would corrupt COBS bytes written before
  // the Device applies its own raw settings. Both fds stay open so the pty
  // survives Device open/close cycles on the slave path.
  int master = -1, slave = -1;
  char path[128] = {0};
  termios raw{};
  cfmakeraw(&raw);
  if (openpty(&master, &slave, path, &raw, nullptr) != 0) {
    std::fprintf(stderr, "openpty failed: %s\n", std::strerror(errno));
    return 1;
  }
  ::fcntl(master, F_SETFL, O_NONBLOCK);
  ::fcntl(STDIN_FILENO, F_SETFL, O_NONBLOCK);
  Sim::serialFd = master;
  Sim::onPinWrite = onPin;
  Sim::onDacWord = onWord;

  Sim::emit("pty %s", path);

  using Clock = std::chrono::steady_clock;
  const auto epoch = Clock::now();
  const uint64_t start = 1000;
  Sim::setClock(start);
  setup();
  for (unsigned i = 0; i < CAMS; i++) driveIdle(i);

  uint64_t lastRx = 0, lastWall = start, lastCpu = cpuUs();
  while (running) {
    pumpControl();
    const uint64_t wall =
        start + uint64_t(std::chrono::duration_cast<std::chrono::microseconds>(
                             Clock::now() - epoch)
                             .count());
    const uint64_t late = wall > Sim::nowUs() ? wall - Sim::nowUs() : 0;
    behind.worst = std::max(behind.worst, late);
    behind.sum += late;
    behind.n++;
    const uint64_t cpu = cpuUs(), spent = cpu - lastCpu + loopUs, passed = wall - lastWall;
    behind.withheld = std::max(behind.withheld, passed > spent ? passed - spent : 0);
    lastWall = wall, lastCpu = cpu;
    if (rxIntervalUs) Sim::serialRxOpen = wall - lastRx >= rxIntervalUs;
    for (unsigned n = 0; n < PASSES_PER_BURST && Sim::nowUs() < wall; n++) {
      {
        Sim::Firmware firmware;
        loop();
      }
      Sim::advanceNs(PASS_NS);
      if (rxIntervalUs && Sim::serialRxOpen) {
        Sim::serialRxOpen = false;
        lastRx = wall;
      }
    }
    if (loopUs > 0) std::this_thread::sleep_for(std::chrono::microseconds(loopUs));
  }

  Sim::save(Sim::Reset::Power);
  Sim::emit("bye");
  ::close(master);
  ::close(slave);
  return 0;
}
