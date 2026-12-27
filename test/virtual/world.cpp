// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include "world.h"

#include <algorithm>
#include <cerrno>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fcntl.h>
#include <sys/socket.h>
#include <unistd.h>
#include <utility>

#include "../../firmware/include/Board.h"
#include "../../firmware/include/Firmware.h"
#include "../../firmware/include/Motion.h"
#include "../../firmware/include/Safety.h"
#include "../fw-sim/sim.h"
#include "PortPipe.h"
#include "Serial.h"

static Virtual::World *world = nullptr;

std::ptrdiff_t SerialWrite(SerialDescriptor, const void *data, size_t bytes) {
  world->transmit(static_cast<const uint8_t *>(data), bytes);
  return std::ptrdiff_t(bytes);
}
bool SerialDrain(SerialDescriptor, int) { return true; }
void SerialClose(SerialDescriptor fd) { ::close(fd); }

#ifndef FOVEA_VIRTUAL_CORE
namespace PortPipe {
void registerLink(Link *) {}
void unregisterLink(Link *) {}
} // namespace PortPipe
#endif

namespace Virtual {

static void require(bool ok, const char *what) {
  if (ok)
    return;
  std::fprintf(stderr, "virtual world: %s\n", what);
  std::exit(1);
}

static void pair(int (&fds)[2]) {
  require(::socketpair(AF_UNIX, SOCK_STREAM, 0, fds) == 0, "socketpair");
  for (int fd : fds) {
    int size = 1 << 20;
    ::setsockopt(fd, SOL_SOCKET, SO_SNDBUF, &size, sizeof size);
    ::setsockopt(fd, SOL_SOCKET, SO_RCVBUF, &size, sizeof size);
    ::fcntl(fd, F_SETFL, O_NONBLOCK);
  }
}

static void put(int fd, const std::vector<uint8_t> &bytes) {
  require(::write(fd, bytes.data(), bytes.size()) == ssize_t(bytes.size()), "wire full");
}

static void corrupt(std::vector<uint8_t> &frame) {
  uint8_t &b = frame[frame.size() / 2];
  b = b == 0x55 ? 0xAA : b ^ 0x55;
}

static Costs asked(Costs costs) {
  if (const char *us = std::getenv("READ_US"))
    costs.readNs = int64_t(std::atof(us) * US);
  if (const char *ppm = std::getenv("DRIFT_PPM"))
    costs.driftPpm = std::atof(ppm);
  return costs;
}

World::World(Costs costs) : costs_(asked(costs)) {
  require(!world, "one world per process: the firmware's state is global");
  world = this;
  int controller[2], host[2];
  pair(controller);
  pair(host);
  Sim::serialFd = controller[0];
  controller_ = controller[1];
  linkEnd_ = host[0];
  host_ = host[1];
  Sim::setClock(1000);
  Sim::onPinWrite = [](unsigned pin, uint8_t level) {
    if (pin == Board::enable.number) {
      world->rail_ = level != Board::DISABLE;
      if (!world->rail_)
        world->railDroppedNs_ = world->now_;
    }
    for (unsigned c = 0; c < Board::CAMERA_COUNT; c++)
      if (pin == Board::camera[c].trigger.number)
        level == HIGH ? world->onTrigger(c) : world->onRelease(c);
  };
  setup();
  for (unsigned c = 0; c < Board::CAMERA_COUNT; c++)
    Sim::scheduleEdge(Sim::nowUs(), Board::camera[c].strobe.number, !Board::STROBE_ACTIVE_LEVEL);
  clockUs_ = Sim::nowUs();
  skewPpm_ = costs_.driftPpm;
  controllerPollAt_ = hostPollAt_ = idleAt_ = now_;
#ifndef FOVEA_VIRTUAL_CORE
  link_ = Controller::Link::create(linkEnd_, *this);
#endif
}

World::~World() {
  if (stream_)
    stream_->close();
  stream_.reset();
  if (link_)
    link_->close();
  ::close(controller_);
  ::close(host_);
  world = nullptr;
}

void World::start(Motion::Stream::Options options) {
  stream_ = Motion::Stream::open(link_, options);
  cycleAt_ = now_;
}

void World::close() {
  tasks_.clear();
  stream_->close();
}

bool World::atRest() const { return Motion::atRest(); }

Motion::Stream &World::stream() {
  wake();
  return *stream_;
}

// ---- time -------------------------------------------------------------------

int64_t World::nowNs() {
  if (std::this_thread::get_id() != owner_)
    return now_;
  if (job_)
    return std::exchange(jobRead_, true) ? job_->endNs : job_->startNs;
  if (inCycle_ && !advancing_)
    advance(now_ + costs_.readNs);
  else if (const auto task = std::exchange(meanwhile, nullptr))
    task();
  return now_;
}

void World::sleep(int64_t ns) {
  if (!advancing_)
    advance(now_ + ns);
}

void World::background(std::function<void()> job) {
  jobs_.push_back({now_, now_ + costs_.jobNs, std::move(job)});
}

bool World::pass() {
  if (advancing_)
    return false;
  inCycle_ ? advance(now_ + costs_.passNs) : run(costs_.passNs);
  return true;
}

void World::run(int64_t ns) { runUntil(now_ + ns); }

void World::runUntil(int64_t atNs) {
  while (now_ < atNs) {
    if (!cycler_) {
      advance(atNs);
      continue;
    }
    if (now_ < cycleAt_) {
      advance(std::min({atNs, cycleAt_, now_ + costs_.passNs}));
      continue;
    }
    posted_ = false;
    inCycle_ = true;
    cycler_->cycle();
    inCycle_ = false;
    cycleAt_ = now_ + std::max(streamNs_, posted_ ? 0 : MS);
  }
}

bool World::runUntil(const std::function<bool()> &done, int64_t limitNs) {
  for (const int64_t end = now_ + limitNs; !done();) {
    if (now_ >= end)
      return false;
    run(MS);
  }
  return true;
}

void World::stallHost(int64_t ns) {
  frozen_ = true;
  advance(now_ + ns);
  frozen_ = false;
}

void World::advance(int64_t untilNs) {
  const bool within = std::exchange(advancing_, true);
  while (now_ < untilNs) {
    if (others && !frozen_)
      others();
    const int64_t step = std::min(untilNs - now_, costs_.passNs);
    controllerPass(step);
    now_ += step;
    if (now_ >= hostPollAt_) {
      hostPollAt_ = now_ + costs_.hostPollNs;
      collectFromController();
    }
    if (frozen_)
      continue;
    if ((due() || now_ >= idleAt_) && now_ >= readerAt_)
      receive();
    while (!tasks_.empty() && tasks_.begin()->first <= now_) {
      const auto task = std::move(tasks_.begin()->second);
      tasks_.erase(tasks_.begin());
      task();
    }
    for (size_t i = 0; i < jobs_.size();) {
      if (jobs_[i].endNs > now_) {
        i++;
        continue;
      }
      const Job job = std::move(jobs_[i]);
      jobs_.erase(jobs_.begin() + long(i));
      job_ = &job;
      jobRead_ = false;
      job.run();
      job_ = nullptr;
    }
  }
  advancing_ = within;
}

// ---- the controller ---------------------------------------------------------

void World::controllerPass(int64_t ns) {
  if (stuckUntil_) {
    if (now_ < stuckUntil_)
      return;
    stuckUntil_ = 0;
    Sim::setClock(uint64_t(controllerUs(now_)));
  }
  if (lagNs_ < behindNs_) {
    lagNs_ += ns;
    return;
  }
  // Catches up at ten times its pace.
  for (int k = 0; k < 9 && lagNs_ > behindNs_; k++) {
    const int64_t more = std::min(ns, lagNs_ - behindNs_);
    lagNs_ -= more;
    loopOnce(0);
  }
  loopOnce(ns);
}

void World::loopOnce(int64_t ns) {
  if (now_ >= controllerPollAt_) {
    controllerPollAt_ += costs_.controllerPollNs;
    deliverToController();
  }
  Sim::serialRxOpen = now_ < rxOpenUntil_;
  if (now_ < loopFrom_) {
    rxOpenUntil_ = now_ + MS;
  } else {
    Sim::Firmware firmware;
    loop();
  }
  const int64_t since = now_ + ns - lagNs_ - clockNs_;
  Sim::advanceTo(clockUs_ + uint64_t(since + int64_t(double(since) * skewPpm_ / 1e6)) / 1000);
}

void World::skew(double ppm) {
  clockUs_ = Sim::nowUs();
  clockNs_ = now_ - lagNs_;
  skewPpm_ = ppm;
}

double World::controllerUs(int64_t hostNs) const {
  return double(clockUs_) + double(hostNs - clockNs_) * (1 + skewPpm_ / 1e6) / 1000;
}

void World::deliverToController() {
  for (; !toController_.empty() && toController_.front().atNs <= now_; toController_.pop_front()) {
    put(controller_, toController_.front().bytes);
    rxOpenUntil_ = now_ + MS / 2;
  }
}

void World::tellUnderrun(uint8_t lane, uint64_t agoUs) {
  Sim::Firmware firmware;
  Safety::fault(Packet::FaultKind::Underrun, lane, 0, 0, Sim::nowUs() - agoUs);
}

void World::onTrigger(unsigned camera) {
  Strobe &s = strobes[camera];
  const uint64_t now = Sim::nowUs();
  if (!s.armed || now < s.busyUntilUs)
    return;
  const auto jitter = [&]() -> int64_t {
    if (!s.jitterUs)
      return 0;
    jitterSeed_ = jitterSeed_ * 1664525 + 1013904223;
    return int64_t((jitterSeed_ >> 8) % (2 * s.jitterUs + 1)) - s.jitterUs;
  };
  const uint64_t rise = now + uint64_t(std::max<int64_t>(0, s.riseUs + jitter()));
  const unsigned pin = Board::camera[camera].strobe.number;
  Sim::scheduleEdge(rise, pin, Board::STROBE_ACTIVE_LEVEL);
  if (s.whileTriggered) {
    s.busyUntilUs = UINT64_MAX;
    return;
  }
  const uint64_t fall = std::max<uint64_t>(rise + 1, now + uint64_t(s.fallUs + jitter()));
  Sim::scheduleEdge(fall, pin, !Board::STROBE_ACTIVE_LEVEL);
  s.busyUntilUs = fall + s.readoutUs;
}

void World::onRelease(unsigned camera) {
  Strobe &s = strobes[camera];
  if (s.busyUntilUs != UINT64_MAX)
    return;
  const uint64_t fall = Sim::nowUs() + std::max(1u, s.riseUs);
  Sim::scheduleEdge(fall, Board::camera[camera].strobe.number, !Board::STROBE_ACTIVE_LEVEL);
  s.busyUntilUs = fall + s.readoutUs;
}

// ---- the wire ---------------------------------------------------------------

void World::transmit(const uint8_t *data, size_t size) {
  std::vector<uint8_t> frame(data, data + size);
  log('>', frame);
  frames[1]++;
  int64_t at = now_;
  switch (judge(true, frame)) {
  case Fate::Drop: return;
  case Fate::Corrupt: corrupt(frame); break;
  case Fate::Late: at += lateNs; break;
  case Fate::Refuse: refuse(frame); return;
  case Fate::Pass: break;
  }
  toController_.push_back({at, std::move(frame)});
}

void World::refuse(const std::vector<uint8_t> &request) {
  COBS::RX rx;
  for (uint8_t b : request)
    if (rx.recv(b)) {
      const auto asked = Protocol::RawPacket(rx.data(), rx.len()).header();
      Protocol::RawPacket reply(Protocol::REJ, Protocol::property(asked.header), asked.sequence);
      const std::string text = char(refusal) + refusalReason;
      reply.setData(text.data(), text.size());
      reply.finalize();
      COBS::TX tx;
      require(tx.encode(reply.bytes(), reply.size()), "a refusal too long");
      toHost_.push_back({now_, {tx.data(), tx.data() + tx.size()}, false});
    }
}

static bool isPush(const std::vector<uint8_t> &frame) {
  COBS::RX rx;
  for (uint8_t b : frame)
    if (rx.recv(b))
      return Protocol::method(Protocol::RawPacket(rx.data(), rx.len()).header().header) == Protocol::SYN;
  return false;
}

void World::collectFromController() {
  uint8_t bytes[4096];
  ssize_t n;
  while ((n = ::read(controller_, bytes, sizeof bytes)) > 0)
    for (ssize_t i = 0; i < n; i++) {
      partial_.push_back(bytes[i]);
      if (bytes[i])
        continue;
      std::vector<uint8_t> frame = std::exchange(partial_, {});
      const bool push = isPush(frame);
      switch (judge(false, frame)) {
      case Fate::Drop: continue;
      case Fate::Corrupt: corrupt(frame); break;
      case Fate::Late: toHost_.push_back({now_ + lateNs, std::move(frame), push}); continue;
      case Fate::Refuse:
      case Fate::Pass: break;
      }
      toHost_.push_back({now_, std::move(frame), push});
    }
}

// The link's receive thread: what came, or its idle round.
void World::receive() {
  idleAt_ = now_ + MS;
  readerAt_ = now_ + readerNs_;
  bool came = false, held[2] = {false, false};
  for (auto it = toHost_.begin(); it != toHost_.end();)
    if (held[it->push] |= it->atNs > now_)
      ++it;
    else {
      log('<', it->bytes);
      frames[0]++;
      put(host_, it->bytes);
      it = toHost_.erase(it);
      came = true;
    }
  if (reader_)
    reader_->receive(0);
  if (came)
    wake();
}

void World::wake() {
  posted_ = true;
  if (!inCycle_)
    cycleAt_ = std::min(cycleAt_, now_ + std::max(streamNs_, costs_.wakeNs));
}

void World::log(char direction, const std::vector<uint8_t> &frame) {
  char head[32];
  std::snprintf(head, sizeof head, "%lld %c ", (long long)(now_ - BOOT_NS), direction);
  wire += head;
  static const char DIGITS[] = "0123456789abcdef";
  for (uint8_t b : frame) {
    wire += DIGITS[b >> 4];
    wire += DIGITS[b & 15];
  }
  wire += '\n';
}

Fate World::judge(bool toController, const std::vector<uint8_t> &frame) {
  const Fate fate = relay ? relayed(toController, frame) : Fate::Pass;
  if (told)
    told(toController, frame, fate);
  return fate;
}

Fate World::relayed(bool toController, const std::vector<uint8_t> &frame) {
  COBS::RX rx;
  for (uint8_t b : frame)
    if (rx.recv(b)) {
      const Protocol::RawPacket packet(rx.data(), rx.len());
      const auto header = packet.header();
      Frame f{toController, now_, Protocol::method(header.header), Protocol::property(header.header), header.sequence, {}};
      if (f.method == Protocol::SET && f.property == Protocol::SEGMENTS && packet.dataSize() >= sizeof(Packet::SegmentsHeader)) {
        Packet::SegmentsHeader head;
        std::memcpy(&head, packet.data(), sizeof head);
        f.segments = {head.lane, head.first_seq, head.count};
      }
      Packet::Repeat repeat;
      if (f.method == Protocol::SET && f.property == Protocol::REPEAT && packet.payload(repeat))
        f.segments = {repeat.lane, repeat.first_seq, repeat.count};
      return relay(f);
    }
  return Fate::Pass;
}

} // namespace Virtual
