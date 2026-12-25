// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// Robustness of the simulated firmware. Across reboots (each boot a forked
// child sharing a persisted store image and retained word): watchdog resets,
// the store ignored after WATCHDOG_RESETS_SAFE of them, a crash into safe
// mode and out of it on reconnect, uploads and power-on booting clean, and
// the DIAG hang and crash never needing more than a reconnect or a reboot.
// In one boot: random bytes, bit-flipped and truncated packets, every
// message type at full rate, a host that stops reading, the lease, the LOG
// budget; throughout, no heap use, the watchdog fed, tick jitter within bound
// and VERSION answered.
#include <cstdio>
#include <functional>
#include <map>
#include <random>
#include <string>
#include <sys/wait.h>
#include <unistd.h>

#include <COBS/TX.h>

#include "../firmware/include/Boot.h"
#include "../firmware/include/Global.h"
#include "../firmware/include/Platform.h"
#include "../firmware/include/Store.h"
#include "fw-sim/bench.h"
#include "fw-sim/records.h"
#include "fw-sim/sim.h"

using namespace Bench;
using Packet::Disarm;
using Packet::Grant;
using Records::Bytes;

namespace {

void version() {
  const auto v = as<Packet::Version>(await(get(Protocol::VERSION)));
  CHECK(v.major == 4);
}

RawPacket bind(uint32_t l, uint32_t r, uint32_t c) {
  return await(set(Protocol::BIND, Packet::Bind{{}, {l, r, c}, 0, 0}));
}

Grant lifted() {
  const auto reply = enable(true, Packet::Profile::Lifted);
  enable(false);
  return Grant(reply.grant);
}

RawPacket storeOp(Protocol::Method method, const Bytes &payload) {
  return await(send(method, Protocol::STORE, payload.data(), payload.size()));
}

template <typename T> Bytes bytes(const T &v) {
  Bytes out(sizeof v);
  std::memcpy(out.data(), &v, sizeof v);
  return out;
}

uint8_t listed() {
  const auto reply = storeOp(
      Protocol::GET, bytes(Packet::StoreList{uint8_t(Packet::StoreOp::List), 0}));
  CHECK(status(reply) == Status::Ok && reply.dataSize() >= sizeof(Packet::StoreListReply));
  Packet::StoreListReply head;
  std::memcpy(&head, reply.data(), sizeof head);
  return head.total;
}

// ---- across reboots --------------------------------------------------------

// Boots the firmware in a forked child with the persisted state in `file`,
// after `before` adjusts it; returns the child's exit status: 0 when `body`
// returned, Sim::RESET_EXIT on reset.
int reboot(const std::string &file, const std::function<void()> &body,
           const std::function<void()> &before = {}) {
  std::fflush(stdout);
  std::fflush(stderr);
  const pid_t pid = ::fork();
  CHECK(pid >= 0);
  if (pid == 0) {
    Sim::persist(file.c_str());
    if (before) before();
    Bench::boot();
    run(1000);
    body();
    std::fflush(stdout);
    ::_exit(0);
  }
  int status = 0;
  CHECK(::waitpid(pid, &status, 0) == pid && WIFEXITED(status));
  return WEXITSTATUS(status);
}

[[noreturn]] void hang() {
  Sim::watchdogEnforced = true;
  Sim::advanceNs(uint64_t(Boot::WATCHDOG_TIMEOUT_MS) * 1'000'000 + 1'000'000);
  std::fprintf(stderr, "watchdog did not reset\n");
  std::exit(1);
}

void seed() {
  using namespace Records;
  for (const Bytes &r :
       {record(Subject::L, 0x11, mirror(2000)), record(Subject::R, 0x12, mirror(2100)),
        record(Subject::Rig, 0x15, binding(0x11, 0x12))})
    CHECK(!Store::commit(r.data(), uint16_t(r.size())));
}

void watchdog(const std::string &file) {
  ::unlink(file.c_str());
  CHECK(reboot(file, [] {
          const auto s = state();
          CHECK(!s.safe_mode && !s.store_ignored && s.watchdog_resets == 0 &&
                s.disarm == uint8_t(Disarm::None));
          seed();
          CHECK(status(bind(101, 102, 103)) == Status::Ok);
          CHECK(lifted() == Grant::Granted);
          hang();
        }) == Sim::RESET_EXIT);
  for (uint8_t n = 1; n < L::WATCHDOG_RESETS_SAFE; n++)
    CHECK(reboot(file, [n] {
            const auto s = state();
            CHECK(!s.enabled && s.disarm == uint8_t(Disarm::Watchdog) &&
                  s.watchdog_resets == n && !s.store_ignored &&
                  s.store_revision == 3 && !s.safe_mode);
            CHECK(status(bind(101, 102, 103)) == Status::Ok);
            CHECK(lifted() == Grant::Granted);
            hang();
          }) == Sim::RESET_EXIT);
  CHECK(reboot(file, [] {
          auto s = state();
          CHECK(s.watchdog_resets == L::WATCHDOG_RESETS_SAFE &&
                s.store_ignored && s.store_revision == 0 && !s.safe_mode);
          CHECK(listed() == 0);
          CHECK(status(bind(101, 102, 103)) == Status::Ok);
          CHECK(lifted() == Grant::StoreIgnored);
          CHECK(enable(true).enabled == 1);
          enable(false);
          const auto reload =
              storeOp(Protocol::SET, {uint8_t(Packet::StoreOp::Reload)});
          CHECK(status(reload) == Status::Ok);
          s = state();
          CHECK(!s.store_ignored && s.watchdog_resets == 0 &&
                s.store_revision == 3 && listed() == 3);
          run(L::BIND_INTERVAL_US);
          CHECK(status(bind(101, 102, 103)) == Status::Ok);
          CHECK(lifted() == Grant::Granted);
          hang();
        }) == Sim::RESET_EXIT);
  CHECK(reboot(file, [] { CHECK(state().watchdog_resets == 1); }) == 0);
  std::printf("watchdog resets counted, store ignored after %u, reload: OK\n",
              unsigned(L::WATCHDOG_RESETS_SAFE));
}

uint16_t diagnose(Packet::DiagAction action) {
  return set(Protocol::DIAG, Packet::Diag{{}, Packet::DIAG_MAGIC, uint8_t(action),
                                         uint8_t(~uint8_t(action))});
}

[[noreturn]] void diagnosticHang() {
  Sim::watchdogEnforced = true;
  diagnose(Packet::DiagAction::Hang);
  run(uint64_t(Boot::WATCHDOG_TIMEOUT_MS) * 1000 + 1'000'000);
  std::fprintf(stderr, "DIAG hang did not reset\n");
  std::exit(1);
}

// The host's upload: it asks for the bootloader at 134 baud, which then
// resets the chip with a reset the hardware may report as a watchdog timeout.
[[noreturn]] void upload() {
  Sim::serialBaud = 134;
  run(1000);
  Sim::reset(Sim::Reset::Watchdog);
}

void clean(uint32_t revision) {
  const auto s = state();
  CHECK(s.watchdog_resets == 0 && s.disarm == uint8_t(Disarm::None) &&
        !s.safe_mode && !s.store_ignored && s.store_revision == revision);
}

// Uploads and power-on boot clean; only our own watchdog timeout counts.
void boots(const std::string &file) {
  ::unlink(file.c_str());
  CHECK(reboot(file, [] {
          clean(0);
          seed();
          diagnosticHang();
        }) == Sim::RESET_EXIT);
  CHECK(reboot(file, [] {
          const auto s = state();
          CHECK(s.watchdog_resets == 1 && s.disarm == uint8_t(Disarm::Watchdog));
          upload();
        }) == Sim::RESET_EXIT);
  CHECK(reboot(file, [] {
          clean(3);
          upload();
        }) == Sim::RESET_EXIT);
  CHECK(reboot(file, [] { clean(3); }) == 0);
  // Power lost: no record survives and stale watchdog flags do not count.
  CHECK(reboot(
            file, [] { clean(3); },
            [] {
              Sim::save(Sim::Reset::Power);
              Sim::chip.srsr |= Platform::SRSR_WDOG;
            }) == 0);
  std::puts("uploads and power-on boot clean, a watchdog timeout counts: OK");
}

// DIAG is refused unless exact and idle, and neither action needs more than a
// reconnect or a reboot to recover from.
void diagnostics(const std::string &file) {
  ::unlink(file.c_str());
  CHECK(reboot(file, [] {
          seed();
          const auto request = [](uint32_t magic, uint8_t action, uint8_t check) {
            return status(await(set(Protocol::DIAG,
                                    Packet::Diag{{}, magic, action, check})));
          };
          CHECK(request(0x12345678, 1, 0xFE) == Status::Malformed);
          CHECK(request(Packet::DIAG_MAGIC, 1, 0xFF) == Status::Malformed);
          CHECK(request(Packet::DIAG_MAGIC, 3, 0xFC) == Status::Malformed);
          CHECK(request(Packet::DIAG_MAGIC, 0, 0xFF) == Status::Malformed);
          CHECK(status(await(send(Protocol::SET, Protocol::DIAG, "DIAG", 4))) ==
                Status::Malformed);
          CHECK(status(await(send(Protocol::GET, Protocol::DIAG, "D", 1))) ==
                Status::Malformed);
          CHECK(enable(true).enabled == 1);
          for (auto action : {Packet::DiagAction::Hang, Packet::DiagAction::Crash})
            CHECK(status(await(diagnose(action))) == Status::Busy);
          const uint16_t off = set(Protocol::ENABLE, Packet::Enable{{}, 0, 0});
          CHECK(status(await(diagnose(Packet::DiagAction::Crash))) == Status::Busy);
          CHECK(status(await(off)) == Status::Ok);
          const Packet::Trigger later{now() + 200'000, 1000, Packet::CAM_L};
          CHECK(status(triggers(0, {later})) == Status::Ok);
          CHECK(status(await(diagnose(Packet::DiagAction::Hang))) == Status::Busy);
          CHECK(status(halt()) == Status::Ok);
          diagnose(Packet::DiagAction::Crash);
          run(10'000);
          std::fprintf(stderr, "DIAG crash did not restart\n");
          std::exit(1);
        }) == Sim::RESET_EXIT);
  CHECK(reboot(file, [] {
          const auto s = state();
          CHECK(s.safe_mode && !s.enabled && s.disarm == uint8_t(Disarm::Crash) &&
                s.store_revision == 3);
          for (auto action : {Packet::DiagAction::Hang, Packet::DiagAction::Crash})
            CHECK(status(await(diagnose(action))) == Status::SafeMode);
          Sim::serialDtr = false;
          run(1000);
          std::fprintf(stderr, "no restart on reconnect\n");
          std::exit(1);
        }) == Sim::RESET_EXIT);
  for (uint8_t n = 0; n <= L::WATCHDOG_RESETS_SAFE; n++)
    CHECK(reboot(file, [n] {
            const auto s = state();
            CHECK(!s.safe_mode && s.watchdog_resets == n &&
                  s.store_ignored == (n >= L::WATCHDOG_RESETS_SAFE));
            version();
            CHECK(enable(true).enabled == 1);
            enable(false);
            diagnosticHang();
          }) == Sim::RESET_EXIT);
  CHECK(reboot(file, [] {
          const auto s = state();
          CHECK(s.store_ignored && !s.safe_mode);
          upload();
        }) == Sim::RESET_EXIT);
  CHECK(reboot(file, [] {
          clean(3);
          CHECK(enable(true).enabled == 1);
        }) == 0);
  std::printf("DIAG exact and idle only; crash out by reconnect, %u hangs "
              "out by an upload: OK\n",
              unsigned(L::WATCHDOG_RESETS_SAFE) + 1);
}

Packet::DiagReport report() {
  const auto reply = await(get(Protocol::DIAG));
  CHECK(status(reply) == Status::Ok && reply.dataSize() == sizeof(Packet::DiagReport));
  Packet::DiagReport r;
  std::memcpy(&r, reply.data(), sizeof r);
  return r;
}

void expect(Packet::ResetCause cause, Packet::BootExit exit, uint8_t copies) {
  const auto r = report();
  if (r.cause != uint8_t(cause) || r.exit != uint8_t(exit) || r.copies != copies) {
    std::fprintf(stderr, "boot: cause %u exit %u copies %u srsr %08x\n",
                 unsigned(r.cause), unsigned(r.exit), unsigned(r.copies), r.srsr);
    std::exit(1);
  }
}

constexpr uint8_t BOTH = Packet::FOUND | Packet::KEPT;

// Every path into safe mode and every watchdog path, then the record lost to
// the bootloader, to a bad CRC and to every reset (each reset then reads by
// its status words and the run stays usable). The reset status words decide
// only for a run that ended without a record.
void retention(const std::string &file) {
  using Packet::BootExit;
  using Packet::ResetCause;
  ::unlink(file.c_str());
  CHECK(reboot(file, [] {
          const auto r = report();
          CHECK(r.cause == uint8_t(ResetCause::Power) && r.boot == 1 &&
                (r.srsr & Platform::SRSR_POR) && r.alarm_counts_per_us > 0 &&
                r.copies == Packet::KEPT && r.stopped_pc == 0);
          Sim::fault();
        }) == Sim::RESET_EXIT);
  CHECK(reboot(file, [] {
          expect(ResetCause::Crash, BootExit::Fault, BOTH);
          const auto r = report();
          CHECK(state().safe_mode && r.boot == 2 && r.stopped_pc == Sim::FAULT_PC);
          Sim::serialDtr = false;
          run(1000);
          std::exit(1);
        }) == Sim::RESET_EXIT);
  CHECK(reboot(file, [] {
          expect(ResetCause::Restart, BootExit::Restart, BOTH);
          CHECK(!state().safe_mode && report().stopped_pc == 0);
          crash("injected");
        }) == Sim::RESET_EXIT);
  CHECK(reboot(file, [] {
          expect(ResetCause::Crash, BootExit::RestartSafe, BOTH);
          CHECK(state().safe_mode);
          Sim::serialDtr = false;
          run(1000);
          std::exit(1);
        }) == Sim::RESET_EXIT);
  // A restart nobody recorded: the core's own fault path or a lockup.
  CHECK(reboot(file, [] { Sim::reset(Sim::Reset::Restart); }) ==
        Sim::RESET_EXIT);
  CHECK(reboot(file, [] {
          expect(ResetCause::Crash, BootExit::Running, BOTH);
          CHECK(state().safe_mode);
          Sim::serialDtr = false;
          run(1000);
          std::exit(1);
        }) == Sim::RESET_EXIT);
  CHECK(reboot(file, [] { hang(); }) == Sim::RESET_EXIT);
  CHECK(reboot(file, [] {
          expect(ResetCause::Watchdog, BootExit::Watchdog, BOTH);
          const auto r = report();
          CHECK(r.watchdog_resets == 1 && !(r.srsr & Platform::SRSR_WDOG) &&
                r.stopped_pc == Sim::WARNING_PC);
          Sim::watchdogWarningMasked = true;
          hang();
        }) == Sim::RESET_EXIT);
  CHECK(reboot(file, [] {
          expect(ResetCause::Watchdog, BootExit::Running, BOTH);
          CHECK(report().watchdog_resets == 2 && state().watchdog_resets == 2);
          upload();
        }) == Sim::RESET_EXIT);
  CHECK(reboot(file, [] {
          expect(ResetCause::Upload, BootExit::Handoff, BOTH);
          CHECK(state().watchdog_resets == 0 && report().boot == 10);
          hang();
        }) == Sim::RESET_EXIT);
  // The bootloader overwrote the record: an upload, not a crash, and the
  // watchdog count starts over.
  CHECK(reboot(file, [] {
          CHECK(state().watchdog_resets == 1);
          Sim::reset(Sim::Reset::Bootloader);
        }) == Sim::RESET_EXIT);
  CHECK(reboot(file, [] {
          expect(ResetCause::Upload, BootExit::None, Packet::KEPT);
          const auto s = state();
          CHECK(!s.safe_mode && s.watchdog_resets == 0 && report().boot == 1);
        }) == 0);

  // A record that fails its CRC is no record.
  ::unlink(file.c_str());
  CHECK(reboot(file, [] { upload(); }) == Sim::RESET_EXIT);
  CHECK(reboot(
            file,
            [] {
              const auto r = report();
              CHECK(r.exit == uint8_t(BootExit::None) && r.copies == Packet::KEPT);
            },
            [] { Sim::chip.ram[1] ^= 1; }) == 0);

  // Nothing survives a reset: every boot reads by its status words.
  Sim::ramSurvives = false;
  ::unlink(file.c_str());
  CHECK(reboot(file, [] { Sim::fault(); }) == Sim::RESET_EXIT);
  CHECK(reboot(file, [] {
          expect(ResetCause::Upload, BootExit::None, Packet::KEPT);
          const auto s = state();
          CHECK(!s.safe_mode && s.watchdog_resets == 0);
          CHECK(enable(true).enabled == 1);
          enable(false);
          Sim::watchdogWarningMasked = true;
          hang();
        }) == Sim::RESET_EXIT);
  CHECK(reboot(file, [] {
          expect(ResetCause::Watchdog, BootExit::None, Packet::KEPT);
          CHECK(report().srsr & Platform::SRSR_WDOG && state().watchdog_resets == 1);
        }) == 0);
  Sim::ramSurvives = true;
  std::puts("boot record: fault, crash, unrecorded restart, watchdog warning "
            "and bite with the interrupted PC, upload by handoff and by a "
            "lost record, CRC rejects a bad record, none reads by the reset "
            "status: OK");
}

void safeMode(const std::string &file) {
  ::unlink(file.c_str());
  CHECK(reboot(file, [] {
          seed();
          CHECK(enable(true).enabled == 1);
          crash("injected");
        }) == Sim::RESET_EXIT);
  CHECK(reboot(file, [] {
          const auto s = state();
          CHECK(s.safe_mode && !s.enabled && s.disarm == uint8_t(Disarm::Crash) &&
                s.watchdog_resets == 0 && s.store_revision == 3);
          version();
          const Packet::Enable on{{}, 1, 0};
          CHECK(status(await(set(Protocol::ENABLE, on))) == Status::SafeMode);
          const Packet::Enable off{{}, 0, 0};
          CHECK(status(await(set(Protocol::ENABLE, off))) == Status::Ok);
          CHECK(status(await(set(Protocol::BIAS, Packet::Bias{{}, 32000}))) ==
                Status::SafeMode);
          CHECK(status(await(get(Protocol::BIND))) == Status::SafeMode);
          CHECK(status(await(set(Protocol::LOG_LEVEL,
                                 Packet::LogLevel{{}, Packet::LogLevel::WARN}))) ==
                Status::Ok);
          CHECK(listed() == 3);
          CHECK(status(storeOp(Protocol::SET,
                               bytes(Packet::StoreCommit{
                                   uint8_t(Packet::StoreOp::Commit), 100}))) ==
                Status::SafeMode);
          CHECK(status(storeOp(Protocol::SET,
                               bytes(Packet::StoreFormat{
                                   uint8_t(Packet::StoreOp::Format),
                                   Packet::STORE_FORMAT_MAGIC}))) == Status::Ok);
          CHECK(listed() == 0);
          // A reconnect restarts out of safe mode.
          Sim::serialDtr = false;
          run(1000);
          std::fprintf(stderr, "no restart on reconnect\n");
          std::exit(1);
        }) == Sim::RESET_EXIT);
  CHECK(reboot(file, [] {
          const auto s = state();
          CHECK(!s.safe_mode && s.store_revision == 4);
          CHECK(enable(true).enabled == 1);
        }) == 0);
  std::puts("crash into safe mode, its allowlist, reconnect out of it: OK");
}

// ---- one boot ----------------------------------------------------------------

std::mt19937 rng(11);

Bytes encoded(RawPacket packet) {
  packet.finalize();
  COBS::TX tx;
  CHECK(tx.encode(packet.bytes(), packet.size()));
  return Bytes(tx.data(), tx.data() + tx.size());
}

RawPacket sample() {
  static const Protocol::Property properties[] = {
      Protocol::VERSION, Protocol::STATE,   Protocol::ENABLE, Protocol::BIAS,
      Protocol::LOG_LEVEL, Protocol::SEGMENTS, Protocol::TRIGGERS,
      Protocol::HALT,    Protocol::STORE,   Protocol::BIND,   Protocol::DIAG};
  RawPacket p(rng() % 2 ? Protocol::GET : Protocol::SET,
              properties[rng() % std::size(properties)], uint16_t(rng()));
  uint8_t data[Protocol::MAX_PACKET];
  for (auto &b : data) b = uint8_t(rng());
  p.setData(data, rng() % (Protocol::MAX_PACKET - sizeof(Protocol::Header)));
  return p;
}

void garbage() {
  const uint64_t gap0 = Sim::watchdogMaxGapNs();
  (void)gap0;
  for (int round = 0; round < 200; round++) {
    Bytes noise(rng() % 600);
    for (auto &b : noise) b = uint8_t(rng());
    sendBytes(noise);
    Bytes flipped = encoded(sample());
    flipped[rng() % flipped.size()] ^= uint8_t(1u << (rng() % 8));
    sendBytes(flipped);
    Bytes truncated = encoded(sample());
    truncated.resize(rng() % truncated.size());
    truncated.push_back(0);
    sendBytes(truncated);
    // A packet with a valid checksum and random content.
    sendBytes(encoded(sample()));
    sendBytes({0});
    run(500);
    if (round % 20 == 0) version();
  }
  run(10'000);
  discard();
  if (state().enabled) enable(false);
  version();
  std::puts("random bytes, flipped, truncated and random packets: OK");
}

void flood() {
  run(L::ENABLE_INTERVAL_US);
  std::map<Protocol::Property, std::map<Status, unsigned>> tally;
  std::vector<std::pair<Protocol::Property, uint16_t>> sent;
  const Packet::SegmentsHeader segHead{0, 1, 0, 0};
  const Packet::Segment seg{1000, 0, 0, 0, 0, 0, 0};
  uint8_t segments[sizeof segHead + sizeof seg];
  std::memcpy(segments, &segHead, sizeof segHead);
  std::memcpy(segments + sizeof segHead, &seg, sizeof seg);
  const Packet::TriggersHeader truncate{0, 0};
  for (int i = 0; i < 60; i++) {
    sent.push_back({Protocol::VERSION, get(Protocol::VERSION)});
    sent.push_back({Protocol::STATE, get(Protocol::STATE)});
    sent.push_back({Protocol::BIAS,
                    set(Protocol::BIAS, Packet::Bias{{}, uint16_t(30000 + i)})});
    sent.push_back({Protocol::ENABLE,
                    set(Protocol::ENABLE, Packet::Enable{{}, uint8_t(i % 2), 0})});
    sent.push_back({Protocol::LOG_LEVEL,
                    set(Protocol::LOG_LEVEL,
                        Packet::LogLevel{{}, Packet::LogLevel::WARN})});
    sent.push_back({Protocol::SEGMENTS, send(Protocol::SET, Protocol::SEGMENTS,
                                             segments, sizeof segments)});
    sent.push_back({Protocol::TRIGGERS, send(Protocol::SET, Protocol::TRIGGERS,
                                             &truncate, sizeof truncate)});
    sent.push_back({Protocol::HALT, send(Protocol::SET, Protocol::HALT, nullptr, 0)});
    const auto list = bytes(Packet::StoreList{uint8_t(Packet::StoreOp::List), 0});
    sent.push_back({Protocol::STORE, send(Protocol::GET, Protocol::STORE,
                                          list.data(), list.size())});
    sent.push_back({Protocol::BIND, set(Protocol::BIND,
                                        Packet::Bind{{}, {1, 2, 3}, 0, 0})});
    sent.push_back({Protocol::Property(0x0E), get(Protocol::Property(0x0E))});
  }
  for (auto [property, seq] : sent)
    tally[property][status(await(seq, 2'000'000))]++;
  CHECK(tally[Protocol::VERSION][Status::Ok] == 60);
  CHECK(tally[Protocol::STATE][Status::Ok] == 60);
  CHECK(tally[Protocol::BIAS][Status::Throttled] > 0);
  unsigned enables = 0;
  for (auto [code, n] : tally[Protocol::ENABLE]) enables += n;
  CHECK(enables == 60);
  CHECK(tally[Protocol::BIND][Status::Throttled] > 0);
  CHECK(tally[Protocol::BIND][Status::Ok] >= 1);
  CHECK(tally[Protocol::STORE][Status::Ok] == 60);
  CHECK(tally[Protocol::Property(0x0E)][Status::Unknown] == 60);
  run(L::ENABLE_INTERVAL_US);
  discard();
  if (state().enabled) enable(false);
  // Re-enabling right after a disarm completes is throttled.
  const Packet::Enable on{{}, 1, 0};
  CHECK(status(await(set(Protocol::ENABLE, on))) == Status::Throttled);
  run(L::ENABLE_INTERVAL_US);
  CHECK(status(await(set(Protocol::ENABLE, on))) == Status::Ok);
  CHECK(status(await(set(Protocol::ENABLE, Packet::Enable{{}, 0, 0}))) ==
        Status::Ok);
  version();
  std::printf("every message type at full rate (%zu requests), throttled "
              "BIAS %u BIND %u, ENABLE after a disarm: OK\n",
              sent.size(), tally[Protocol::BIAS][Status::Throttled],
              tally[Protocol::BIND][Status::Throttled]);
}

void jitter() {
  const auto saved = Sim::serialByteNs;
  Sim::serialByteNs = 100;
  enable(true);
  state();
  const uint64_t end = now() + 1'000'000;
  while (now() < end) {
    for (int i = 0; i < 4; i++) get(Protocol::STATE);
    Bytes noise(200);
    for (auto &b : noise) b = uint8_t(rng());
    sendBytes(noise);
    sendBytes({0});
    run(1000);
    discard();
  }
  const auto s = state();
  CHECK(s.enabled && s.tick_jitter_us <= L::TICK_TOLERANCE_US &&
        s.max_late_write_us < L::TICK_US);
  enable(false);
  Sim::serialByteNs = saved;
  std::printf("tick jitter %u us, late write %u us under 1 s of traffic: OK\n",
              s.tick_jitter_us, s.max_late_write_us);
}

// FAULT TxDropped: `count` the packets of this burst, `value` the total since
// boot, as STATE tx_dropped, which never resets.
void deafHost() {
  discard();
  const uint32_t before = state().tx_dropped;
  uint32_t total = before;
  for (int burst = 0; burst < 2; burst++) {
    hostReading(false);
    for (int i = 0; i < 200; i++) get(Protocol::STATE);
    for (int i = 0; i < 100; i++) Global::log("x", 1);
    run(200'000);
    hostReading(true);
    run(20'000);
    std::vector<Packet::Fault> drops;
    for (auto &f : pushes(Protocol::FAULT)) {
      const auto fault = as<Packet::Fault>(f.packet);
      if (fault.kind == uint8_t(Packet::FaultKind::TxDropped))
        drops.push_back(fault);
    }
    discard();
    const auto s = state();
    CHECK(s.tx_dropped >= total + 200 && drops.size() == 1 &&
          drops[0].count == s.tx_dropped - total &&
          drops[0].value == int32_t(s.tx_dropped));
    CHECK(state().tx_dropped == s.tx_dropped);
    total = s.tx_dropped;
  }
  version();
  std::printf("host stops reading: %u packets dropped in two bursts, FAULT "
              "count per burst and value cumulative, never blocked: OK\n",
              total - before);
}

std::vector<int32_t> faults(Packet::FaultKind kind) {
  std::vector<int32_t> values;
  for (auto &f : pushes(Protocol::FAULT))
    if (const auto fault = as<Packet::Fault>(f.packet); fault.kind == uint8_t(kind))
      values.push_back(fault.value);
  return values;
}

// Requests are answered although the USB driver miscounts by 90 bytes.
void miscounted() {
  discard();
  for (const int uncounted : {90, -90}) {
    Sim::serialUncounted = uncounted;
    for (int i = 0; i < 20; i++) CHECK(status(await(get(Protocol::STATE), 5000)) == Status::Ok);
    run(20'000);
    CHECK(faults(Packet::FaultKind::UsbCount) == std::vector<int32_t>{-uncounted});
  }
  Sim::serialUncounted = 0;
  std::puts("USB byte count 90 too low or too high: every request answered at once: OK");
}

void cutFrame() {
  discard();
  for (const auto &cut : {std::vector<uint8_t>{40, 1, 2, 3}, std::vector<uint8_t>(600, 0xFF)}) {
    sendBytes(cut);
    run(L::FRAME_TIMEOUT_US + 1000);
    CHECK(status(await(get(Protocol::STATE), 5000)) == Status::Ok);
    run(20'000);
    CHECK(faults(Packet::FaultKind::FrameTimeout) == std::vector<int32_t>{0});
  }
  // Without the pause a cut frame costs the request after it, and no more.
  sendBytes({40, 1, 2, 3});
  get(Protocol::STATE);
  CHECK(status(await(get(Protocol::STATE), 5000)) == Status::Ok);
  std::puts("a cut frame never holds up later requests: OK");
}

void lease() {
  enable(true);
  const uint64_t enabled = now();
  // Garbage, silent requests and refused requests renew nothing.
  while (now() < enabled + L::LEASE_US + 100'000) {
    sendBytes({1, 2, 3, 0, 9, 9, 0});
    send(Protocol::GET, Protocol::STATE, nullptr, 0, true);
    get(Protocol::Property(0x0E));
    run(20'000);
  }
  discard();
  const auto s = state();
  CHECK(!s.enabled && s.disarm == uint8_t(Disarm::Lease));
  std::puts("lease renewed only by acknowledged requests: OK");
}

void logBudget() {
  discard();
  for (int i = 0; i < 1000; i++) Global::log("burst", 5);
  run(10'000);
  const auto logs = pushes(Protocol::LOG).size();
  unsigned dropped = 0;
  for (auto &f : pushes(Protocol::FAULT)) {
    const auto fault = as<Packet::Fault>(f.packet);
    if (fault.kind == uint8_t(Packet::FaultKind::LogDropped))
      dropped = fault.count;
  }
  CHECK(logs <= Global::LOG_BURST + 2 && dropped > 0);
  run(1'000'000);
  discard();
  for (int i = 0; i < 10; i++) Global::log("after", 5);
  run(10'000);
  CHECK(pushes(Protocol::LOG).size() == 10);
  std::printf("LOG budget: %zu of 1000 sent, LogDropped count %u: OK\n", logs,
              dropped);
}

void inOneBoot() {
  {
    Sim::Firmware firmware;
    delete new int(1);
  }
  CHECK(Sim::firmwareAllocations() == 1);
  Bench::boot();
  Sim::watchdogEnforced = true;
  run(1000);
  garbage();
  flood();
  jitter();
  deafHost();
  miscounted();
  cutFrame();
  lease();
  logBudget();
  CHECK(Sim::firmwareAllocations() == 1);
  const uint64_t gap = Sim::watchdogMaxGapNs();
  CHECK(gap < Sim::watchdogTimeoutNs() / 4);
  std::printf("no heap after setup, longest watchdog feed gap %llu us: OK\n",
              (unsigned long long)(gap / 1000));
}

} // namespace

int main() {
  const char *tmp = std::getenv("TMPDIR");
  std::string pattern = std::string(tmp && *tmp ? tmp : "/tmp") + "/fw-robust-XXXXXX";
  char *dir = ::mkdtemp(pattern.data());
  CHECK(dir);
  const std::string file = std::string(dir) + "/persist";
  watchdog(file);
  safeMode(file);
  boots(file);
  diagnostics(file);
  retention(file);
  ::unlink(file.c_str());
  ::rmdir(dir);
  inOneBoot();
}
