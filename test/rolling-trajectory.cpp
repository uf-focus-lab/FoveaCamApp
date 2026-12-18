// Copyright (c) 2026 Yuxuan Zhang. MIT license.
#include "../firmware/include/Board.h"
#include "../firmware/include/Safety.h"
#include "../firmware/include/Capture.h"
#include "../firmware/include/Dac.h"
#include "../firmware/include/Trajectory.h"
#include "../firmware/include/Visit.h"
#include "fw-sim/sim.h"
#include <Protocol/Limits.h>
#include <algorithm>
#include <cassert>
#include <fcntl.h>
#include <initializer_list>
#include <iostream>
#include <unistd.h>
#include <vector>

namespace {
namespace V = Visit;
namespace C = Packet::Command;
constexpr uint64_t epoch = (1ULL << 32) - 40;
constexpr uint8_t L = C::CAM_L, R = C::CAM_R;
int replies;
std::vector<unsigned> triggers;

void step(uint64_t t) {
  Sim::setManualClock(t);
  Global::time.update();
  Dac::tick();
  Trajectory::tick();
  Capture::tick();
}

void strobe(unsigned eye, bool high) {
  unsigned pin = Board::camera[eye].strobe.number;
  Sim::setInputPin(pin, high ? Board::STROBE_ACTIVE_LEVEL : !Board::STROBE_ACTIVE_LEVEL);
  Sim::fireIsr(pin);
  Capture::tick();
}

std::vector<V::Event> drain() {
  COBS::RX rx;
  std::vector<V::Event> events;
  uint8_t buf[512];
  ssize_t n;
  while ((n = read(replies, buf, sizeof(buf))) > 0)
    for (ssize_t i = 0; i < n; ++i)
      if (rx.recv(buf[i])) {
        Protocol::RawPacket p(rx.get());
        assert(p.validate() == Protocol::header(Protocol::SYN, Protocol::CMD_TRAJECTORY));
        assert(p.dataSize() == sizeof(V::Event));
        V::Event e;
        std::memcpy(&e, p.data(), sizeof(e));
        assert(e.tag == 0xf0);
        events.push_back(e);
      }
  return events;
}

V::Status status;
template<class T>
bool send(const T &obj, uint32_t *digest = nullptr, size_t n = sizeof(T)) {
  auto *bytes = reinterpret_cast<const uint8_t *>(&obj);
  if (V::handle({bytes, n}, status)) return false;
  if (digest) for (size_t i = 0; i < n; ++i) *digest = (*digest ^ bytes[i]) * 0x01000193;
  return true;
}
V::Status probe() {
  const uint8_t p[] = {V::STATUS, 1};
  assert(send(p));
  return status;
}
void stop(uint32_t run) {
  assert(send(V::RunKey{V::STOP, run}));
}
constexpr uint16_t BIAS = 30000;
constexpr uint16_t OFFSET = BIAS - 1000;
C::MirrorPosition pos(uint16_t n) {
  const auto a = uint16_t(n + OFFSET), b = uint16_t(2 * BIAS - a);
  return {{a, b, a, b}};
}
uint16_t value(const C::MirrorPosition &p) { return p.ch[0] - OFFSET; }

V::Seal prepareSamples(uint32_t run, uint32_t id, uint32_t prev, uint64_t t,
                       std::initializer_list<C::TrajectorySample> samples, uint8_t eyes,
                       uint32_t offset = 25, uint32_t pulse = 20) {
  const auto count = static_cast<uint8_t>(samples.size());
  V::Begin begin{{V::BEGIN, run, id}, prev, t, (samples.end() - 1)->t_offset, 12, count, 1};
  uint32_t digest = 0x811c9dc5;
  assert(send(begin, &digest));
  struct Chunk {
    V::Data d;
    C::TrajectorySample sample[4];
  } chunk{{{V::DATA, run, id}, 0, count}, {}};
  static_assert(sizeof(Chunk) == 92);
  assert(count <= 4);
  std::copy(samples.begin(), samples.end(), chunk.sample);
  assert(send(chunk, &digest, sizeof(V::Data) + count * sizeof(C::TrajectorySample)));
  assert(send(V::Mark{{V::MARK, run, id}, 0, eyes, offset, pulse}, &digest));
  V::Seal seal{{V::SEAL, run, id}, digest};
  assert(!send(V::Seal{{V::SEAL, run, id}, digest ^ 1U}));
  assert(send(seal));
  seal.key.op = V::QUEUE_NEXT;
  return seal;
}

V::Seal prepare(uint32_t run, uint32_t id, uint32_t prev, uint64_t t, uint16_t from,
                uint16_t to, uint8_t eyes, uint32_t duration = 100) {
  return prepareSamples(run, id, prev, t, {{0, pos(from), pos(from)},
                                         {duration, pos(to), pos(to)}}, eyes);
}

V::Seal prepareSplice(uint32_t run, uint64_t t, uint16_t from) {
  return prepareSamples(run, 1, 0, t, {{0, pos(from), pos(from)},
    {40, pos(from + 40), pos(from + 40)}, {45, pos(from + 45), pos(from + 45)},
    {100, pos(from + 70), pos(from + 70)}}, L);
}

void play(uint64_t t, uint8_t mask, unsigned duration = 100) {
  for (unsigned i = 0; i <= duration; ++i) {
    step(t + i);
    if ((mask & L) && (i == 27 || i == 46)) strobe(1, i == 27);
    if ((mask & R) && (i == 28 || i == 47)) strobe(2, i == 28);
  }
}
} // namespace

namespace Sim {
void onDacWord(uint8_t, const uint8_t *, size_t) {}
void onPinWrite(unsigned pin, uint8_t value) {
  if (value == HIGH && (pin == Board::camera[1].trigger.number || pin == Board::camera[2].trigger.number))
    triggers.push_back(pin);
}
} // namespace Sim

int main() {
  int pipeEnds[2];
  assert(pipe(pipeEnds) == 0);
  replies = pipeEnds[0];
  fcntl(replies, F_SETFL, O_NONBLOCK);
  Sim::serialFd = pipeEnds[1];
  Global::log_level = Packet::Config::Log::OFF;
  Global::system_enabled = true;
  Global::bias_voltage = BIAS;
  Sim::setManualClock(epoch - 60'000);
  Global::time.reset(epoch - 60'000);
  Board::init();
  Capture::init();
  assert(probe().flags == (V::CLOSED));
  assert(!send(prepare(1, 1, 0, epoch - 40'000, 1010, 1020, L)));
  assert(!send(V::Key{V::DISCARD, 1, 2}));
  assert(send(V::Key{V::DISCARD, 1, 1}));
  step(epoch - 1000); // skip one phase slot before staging the next target
  assert(probe().flags == 0 && !status.staged && !status.accepted && triggers.empty());
  const auto source = prepare(1, 1, 0, epoch, 1000, 1100, L);
  assert(send(V::Key{V::DISCARD, 1, 1}));
  uint32_t hash = 0x811c9dc5;
  assert(send(V::Begin{{V::BEGIN, 1, 1}, 0, epoch, 100, 12, 2, 1}, &hash));
  assert(!send(V::Reuse{{V::REUSE, 1, 1}, 1, source.digest ^ 1u}));
  assert(send(V::Reuse{{V::REUSE, 1, 1}, 1, source.digest}, &hash));
  assert(!send(V::Reuse{{V::REUSE, 1, 1}, 1, source.digest}));
  assert(send(V::Mark{{V::MARK, 1, 1}, 0, L|R, 25, 20}, &hash));
  assert(send(V::Seal{{V::SEAL, 1, 1}, hash}));
  const V::Seal first{{V::QUEUE_NEXT, 1, 1}, hash};
  assert(send(first) && send(first)); // lost ACK retry
  assert(Trajectory::begin(0, 2, 80, C::Trajectory::LEFT_ONLY));
  assert(!send(V::Begin{{V::BEGIN, 1, 2}, 0, epoch + 100, 100, 10, 2, 1}));
  assert(!send(prepare(1, 2, 1, epoch + 100, 1099, 1200, L)));
  const auto second = prepare(1, 2, 1, epoch + 100, 1100, 1200, L, 137);
  assert(send(second));
  assert(!send(V::Begin{{V::BEGIN, 1, 3}, 2, epoch + 300, 100, 10, 2, 1}));
  assert(probe().active == 1 && status.queued == 2 && !status.staged);
  play(epoch, L|R);
  assert(probe().active == 2 && status.finished == 1 && value(status.left) == 1100);
  play(epoch + 100, L, 137);
  step(epoch + 500);
  assert(probe().finished == 2 && !status.active && value(status.left) == 1200);
  assert(send(second) && !send(first));
  assert(send(prepare(1, 5, 2, epoch + 600, 1200, 1250, R)));
  play(epoch + 600, R);
  const auto events = drain();
  assert(events.size() == 9 && triggers.size() == 4);
  const auto &m = events[1];
  assert(m.kind == V::MARKER && m.run == 1 && m.visit == 1 && !m.status);
  assert(m.trigger == epoch + 25 && m.release == epoch + 45);
  assert(m.eyes[0].rise == epoch + 27 && m.eyes[0].fall == epoch + 46);
  assert(m.eyes[1].rise == epoch + 28 && m.eyes[1].fall == epoch + 47);
  assert(events.back().kind == V::FINISHED && events.back().visit == 5);
  stop(1);
  assert(!V::reserved() && Dac::owner() == Dac::Owner::POSE);
  assert(!send(second));

  const auto missed = prepare(2, 1, 0, epoch + 800, 1250, 1300, L);
  step(epoch + 800);
  assert(!V::reserved() && !send(missed));
  stop(2);
  assert(send(prepare(3, 1, 0, epoch + 900, 1250, 1300, L)));
  assert(send(prepare(3, 2, 1, epoch + 1000, 1300, 1350, R)));
  step(epoch + 920); // late dispatch cannot replay missed triggers
  assert(probe().fault == V::LATE && !status.queued && value(status.left) == 1250);
  const auto late = drain();
  assert(late.size() == 2 && late[0].kind == V::FAULT && late[1].kind == V::CANCELLED);
  stop(3);

  assert(send(prepare(4, 1, 0, epoch + 1100, 1250, 1300, L|R)));
  assert(send(prepare(4, 2, 1, epoch + 1200, 1300, 1350, R)));
  play(epoch + 1100, L); // no right strobe
  assert(probe().fault == V::INCOMPLETE && !status.queued && !Capture::idle());
  stop(4);
  assert(probe().flags == (V::STOPPING));
  step(epoch + 6300);
  step(epoch + 6301);
  assert(!V::reserved() && !Trajectory::running() && triggers.size() == 6);

  assert(send(prepare(5, 1, 0, epoch + 6400, 1300, 1400, L)));
  assert(send(prepare(5, 2, 1, epoch + 6500, 1400, 1500, R)));
  step(epoch + 6400);
  stop(5);
  play(epoch + 6400, 0);
  assert(probe().flags == (V::CLOSED) && value(status.left) == 1400 && triggers.size() == 6);
  drain();
  assert(send(prepare(6, 1, 0, epoch + 6600, 1400, 1500, L)));
  for (uint64_t t = epoch + 6600; t <= epoch + 6626; ++t) step(t);
  assert(Sim::pinLevel(Board::camera[1].trigger.number) == HIGH);
  Packet::System::Enable::Prototype::SET(0, {});
  assert(!V::reserved() && Capture::idle());
  const auto cancelled = drain();
  assert(cancelled.size() == 3 && cancelled[1].kind == V::MARKER && cancelled[1].status == V::DISABLED);
  assert(cancelled[2].kind == V::CANCELLED && cancelled[2].status == V::DISABLED);
  assert(Sim::pinLevel(Board::camera[1].trigger.number) == LOW);
  assert(!send(V::Begin{{V::BEGIN, 6, 1}, 0, epoch + 6700, 100, 10, 2, 1}));
  Packet::System::Enable::Prototype::SET(0, {.enable = 1});
  const auto held = value(probe().left);
  assert(send(prepare(7, 1, 0, epoch + 6726, held, 1500, R)));
  for (uint64_t t = 0; t <= 26; ++t) step(epoch + 6726 + t);
  assert(Sim::pinLevel(Board::camera[2].trigger.number) == HIGH);
  Packet::System::Enable::Prototype::SET(0, {});
  assert(!Global::system_enabled && !V::reserved() && Capture::idle());
  const auto disabled = drain();
  assert(disabled.size() == 3 && disabled[2].kind == V::CANCELLED && disabled[2].status == V::DISABLED);
  assert(Sim::pinLevel(Board::camera[2].trigger.number) == LOW);
  Packet::System::Enable::Prototype::SET(0, {.enable = 1});
  const auto idle = probe().now;
  prepare(8, 1, 0, idle + 1000, 1000, 1100, L);
  assert(send(V::Key{V::DISCARD, 8, 1}));
  step(Sim::nowUs() + V::MAX_DURATION);
  assert(!V::reserved());

  const auto spliceStart = probe().now + 150;
  const auto rawOffset = Sim::nowUs() - status.now;
  const auto base = value(status.left);
  assert(send(prepareSplice(9, spliceStart, base)));
  assert(!send(V::Begin{{V::BEGIN, 9, 2}, 1, spliceStart + 40, 100, 12, 2, 1}));
  assert(!send(V::Begin{{V::BEGIN, 9, 2}, 1, spliceStart + 46, 100, 12, 2, 1}));
  assert(!send(prepare(9, 2, 1, spliceStart + 45, base + 70, base + 145, R)));
  assert(send(prepare(9, 2, 1, spliceStart + 45, base + 45, base + 145, R)));
  const auto beforeSplice = triggers.size();
  for (unsigned i = 0; i <= 46; ++i) {
    step(rawOffset + spliceStart + i);
    if (i == 27) strobe(1, true);
  }
  assert(probe().active == 1 && status.queued == 2 && !Capture::idle());
  assert(!status.fault && value(status.left) == base + 46 && value(status.right) == base + 46);
  assert(Sim::pinLevel(Board::camera[1].trigger.number) == LOW);
  assert(triggers.size() == beforeSplice + 1);
  step(rawOffset + spliceStart + 47);
  strobe(1, false);
  step(rawOffset + spliceStart + 48);
  assert(probe().active == 2 && !status.queued && status.finished == 1 && value(status.left) == base + 48);
  for (unsigned i = 49; i <= 145; ++i) {
    step(rawOffset + spliceStart + i);
    if (i == 73 || i == 92) strobe(2, i == 73);
  }
  const auto spliced = drain();
  assert(spliced.size() == 6 && triggers.size() == beforeSplice + 2);
  assert(spliced[1].kind == V::MARKER && spliced[1].visit == 1 && spliced[1].status == V::OK);
  assert(spliced[1].release == spliceStart + 45 && spliced[1].eyes[0].fall == spliceStart + 47);
  assert(spliced[2].kind == V::FINISHED && spliced[2].visit == 1);
  assert(spliced[3].kind == V::STARTED && spliced[3].visit == 2);
  assert(spliced[4].kind == V::MARKER && spliced[4].visit == 2 && spliced[4].trigger == spliceStart + 70);
  assert(spliced[5].kind == V::FINISHED && spliced[5].visit == 2);
  stop(9);

  const auto fallbackStart = spliceStart + 200;
  assert(send(prepareSplice(10, fallbackStart, base + 145)));
  const auto overdue = prepare(10, 2, 1, fallbackStart + 45, base + 190, base + 290, R);
  play(rawOffset + fallbackStart, L);
  assert(probe().finished == 1 && value(status.left) == base + 215);
  const auto *error = V::handle({reinterpret_cast<const uint8_t *>(&overdue), sizeof(overdue)}, status);
  assert(error && error->code == Protocol::RejectCode::Late);
  stop(10);
  drain();

  const auto stoppingStart = fallbackStart + 200;
  assert(send(prepareSplice(11, stoppingStart, base + 215)));
  assert(send(prepare(11, 2, 1, stoppingStart + 45, base + 260, base + 360, R)));
  for (unsigned i = 0; i <= 46; ++i) {
    step(rawOffset + stoppingStart + i);
    if (i == 27) strobe(1, true);
  }
  const auto beforeStop = triggers.size();
  stop(11);
  step(rawOffset + stoppingStart + 47);
  strobe(1, false);
  for (unsigned i = 48; i <= 145; ++i) step(rawOffset + stoppingStart + i);
  assert(!V::reserved() && triggers.size() == beforeStop);
  assert(!probe().fault && value(status.left) == base + 360);
  const auto stopped = drain();
  assert(stopped.size() == 5 && stopped[1].kind == V::MARKER && stopped[1].visit == 1);
  assert(stopped.back().kind == V::CANCELLED && stopped.back().visit == 2);

  const auto busyStart = stoppingStart + 200;
  assert(send(prepareSplice(12, busyStart, base + 360)));
  assert(send(prepare(12, 2, 1, busyStart + 45, base + 405, base + 505, R)));
  const auto beforeBusy = triggers.size();
  for (unsigned i = 0; i <= 83; ++i) {
    step(rawOffset + busyStart + i);
    if (i == 27) strobe(1, true);
  }
  assert(probe().fault == V::BUSY && !status.queued && !Capture::idle());
  assert(triggers.size() == beforeBusy + 1); // even the other eye waits for capture drain
  stop(12);
  strobe(1, false);
  step(rawOffset + busyStart + 84);
  assert(!V::reserved() && Capture::idle());
  const auto busy = drain();
  assert(busy.size() == 4 && busy.back().kind == V::MARKER && busy.back().visit == 1);

  const auto leadStart = probe().now + 100;
  const auto p = value(status.left);
  assert(send(prepareSamples(13, 1, 0, leadStart, {{0, pos(p), pos(p)}, {4675, pos(p), pos(p)},
    {11000, pos(p), pos(p)}}, L, 25, 10000)));
  const auto join = leadStart + 4675;
  assert(!send(prepare(13, 2, 1, join, p, p + 10, R)));
  assert(send(prepareSamples(13, 2, 1, join, {{0, pos(p), pos(p)}, {8000, pos(p+800), pos(p+800)}}, R, 7500)));
  for (unsigned i = 0; i <= 12675; ++i) {
    step(rawOffset + leadStart + i);
    if (i == 27 || i == 10020) strobe(1, i == 27);
    if (i == 10021) assert(Sim::pinLevel(Board::camera[1].trigger.number) == HIGH);
    if (i == 6000) assert(probe().active == 1 && status.queued == 2 && value(status.left) > p);
    if (i == 12178 || i == 12197) strobe(2, i == 12178);
  }
  const auto lead = drain();
  assert(lead.size() == 6 && !probe().fault && status.finished == 2);
  assert(lead[1].kind == V::MARKER && lead[1].release == leadStart + 10025);
  assert(lead[4].kind == V::MARKER && lead[4].trigger == join + 7500);
  stop(13);

  const auto early = probe().now + 100;
  assert(send(prepare(14, 1, 0, early, p + 800, p + 800, L)));
  for (unsigned i = 0; i <= 46; ++i) {
    step(rawOffset + early + i);
    if (i == 27 || i == 30) strobe(1, i == 27);
  }
  const auto shortExposure = drain();
  assert(probe().fault == V::STROBE && shortExposure[1].status == V::STROBE);
  assert(shortExposure[1].release == early + 45);
  stop(14);

  constexpr uint16_t count = 1024;
  constexpr uint32_t duration = count - 1;
  constexpr uint8_t chunkLimit = Protocol::Limits::VISIT_CHUNK_SAMPLES;
  constexpr uint32_t cacheRun = 15;
  const auto cacheStart = probe().now + 100;
  const auto initial = status.left;
  const auto final = pos(value(initial) + 1);
  uint32_t firstDigest = 0;
  for (uint32_t id = 1; id <= 6; ++id) {
    uint32_t digest = V::DIGEST_SEED;
    assert(send(V::Begin{{V::BEGIN, cacheRun, id}, 0, cacheStart, duration, 12, count, 1}, &digest));
    for (uint16_t first = 0; first < count; first += chunkLimit) {
      const auto size = static_cast<uint8_t>(std::min<unsigned>(chunkLimit, count - first));
      struct Chunk {
        V::Data header;
        C::TrajectorySample samples[chunkLimit];
      } chunk{{{V::DATA, cacheRun, id}, first, size}, {}};
      for (uint8_t i = 0; i < size; ++i) {
        const uint32_t offset = first + i;
        const auto &pose = offset == duration ? final : initial;
        chunk.samples[i] = {offset, pose, pose};
      }
      assert(send(chunk, &digest, sizeof(V::Data) + size * sizeof(C::TrajectorySample)));
    }
    assert(send(V::Mark{{V::MARK, cacheRun, id}, 0, L, 25, 20}, &digest));
    assert(send(V::Seal{{V::SEAL, cacheRun, id}, digest}));
    assert(send(V::Key{V::DISCARD, cacheRun, id}));
    if (id == 1) firstDigest = digest;
  }
  constexpr uint32_t reused = 7;
  uint32_t digest = V::DIGEST_SEED;
  assert(send(V::Begin{{V::BEGIN, cacheRun, reused}, 0, cacheStart, duration, 12, count, 1}, &digest));
  assert(send(V::Reuse{{V::REUSE, cacheRun, reused}, 1, firstDigest}, &digest));
  assert(send(V::Mark{{V::MARK, cacheRun, reused}, 0, L, 25, 20}, &digest));
  assert(send(V::Seal{{V::SEAL, cacheRun, reused}, digest}));
  assert(send(V::Seal{{V::QUEUE_NEXT, cacheRun, reused}, digest}));
  play(rawOffset + cacheStart, L, duration);
  assert(probe().finished == reused && !status.fault && value(status.left) == value(final));
  stop(cacheRun);

  drain();

  // Simultaneous independent starts share a timestamp, then complete in
  // reverse marker order. Another right pulse runs during the long left one.
  const auto concurrent = probe().now + 100;
  const auto pose = status.left;
  digest = V::DIGEST_SEED;
  assert(send(V::Begin{{V::BEGIN, 16, 1}, 0, concurrent, 11000, 12, 3, 3}, &digest));
  struct ConcurrentChunk {
    V::Data header;
    C::TrajectorySample samples[3];
  } chunk{{{V::DATA, 16, 1}, 0, 3},
          {{0, pose, pose}, {4675, pose, pose}, {11000, pose, pose}}};
  assert(send(chunk, &digest));
  assert(send(V::Mark{{V::MARK, 16, 1}, 0, L, 25, 10000}, &digest));
  assert(!send(V::Mark{{V::MARK, 16, 1}, 1, L | R, 25, 20}));
  assert(!send(V::Mark{{V::MARK, 16, 1}, 1, R, 24, 20}));
  assert(send(V::Mark{{V::MARK, 16, 1}, 1, R, 25, 20}, &digest));
  assert(!send(V::Mark{{V::MARK, 16, 1}, 2, R, 45, 20}));
  assert(!send(V::Mark{{V::MARK, 16, 1}, 2, L, 70, 20}));
  assert(send(V::Mark{{V::MARK, 16, 1}, 2, R, 70, 20}, &digest));
  assert(send(V::Seal{{V::SEAL, 16, 1}, digest}));
  assert(send(V::Seal{{V::QUEUE_NEXT, 16, 1}, digest}));

  // A short successor offset at the splice violates the gap after the left
  // pulse, although the last marker in the bank is already over.
  assert(!send(prepare(16, 2, 1, concurrent + 4675, value(pose), value(pose), R)));
  assert(send(prepareSamples(16, 2, 1, concurrent + 4675,
    {{0, pose, pose}, {8000, pose, pose}}, L | R, 7500)));
  for (unsigned i = 0; i <= 12675; ++i) {
    step(rawOffset + concurrent + i);
    if (i == 25) {
      assert(Sim::pinLevel(Board::camera[1].trigger.number) == HIGH);
      assert(Sim::pinLevel(Board::camera[2].trigger.number) == HIGH);
    }
    if (i == 27 || i == 10025) strobe(1, i == 27);
    if (i == 27 || i == 45 || i == 72 || i == 90)
      strobe(2, i == 27 || i == 72);
    if (i == 90) assert(Sim::pinLevel(Board::camera[1].trigger.number) == HIGH);
    if (i == 12177 || i == 12195) {
      strobe(1, i == 12177);
      strobe(2, i == 12177);
    }
  }
  const auto simultaneous = drain();
  assert(simultaneous.size() == 8 && !probe().fault && status.finished == 2);
  assert(simultaneous[1].marker == 1 && simultaneous[2].marker == 2 && simultaneous[3].marker == 0);
  assert(simultaneous[1].frameId != simultaneous[3].frameId);
  assert(simultaneous[1].trigger == simultaneous[3].trigger);
  assert(simultaneous[1].release == concurrent + 45);
  assert(simultaneous[3].release == concurrent + 10025);
  assert(simultaneous[1].eyes[0].rise == 0 && simultaneous[3].eyes[1].rise == 0);
  assert(simultaneous[4].kind == V::FINISHED && simultaneous[5].kind == V::STARTED);
  assert(simultaneous[6].marker == 0 && simultaneous[6].eyes[0].rise == simultaneous[6].eyes[1].rise);
  stop(16);

  assert(!Trajectory::begin(0, 2, 80, C::Trajectory::LEFT_ONLY));
  close(replies);
  close(pipeEnds[1]);
  std::cout << "Rolling visits, reservations, µs wrap, independent strobes, splice, drain, hold and faults: OK\n";
}
