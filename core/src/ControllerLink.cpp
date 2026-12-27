// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#include "ControllerLink.h"

#include <algorithm>
#include <array>
#include <cerrno>
#include <cstring>
#include <random>
#include <stdexcept>

#ifndef _WIN32
#include <poll.h>
#include <sys/ioctl.h>
#include <unistd.h>
#endif
#if defined(__APPLE__)
#include <pthread.h>
#include <sys/qos.h>
#endif

#include <convert.h>

#include "utils/debug.h"
#include "utils/thread.h"

namespace Controller {

using Protocol::Method;
using Protocol::Property;

static bool transient(int err) {
  return err == EAGAIN || err == EWOULDBLOCK || err == EINTR;
}

static std::string label(Method method, Property property) {
  return convert<std::string>(method) + ":" + convert<std::string>(property);
}

static Response failed(Failure failure, std::string reason) {
  Response response;
  response.failure = failure;
  response.reason = std::move(reason);
  return response;
}

Link::Link(SerialDescriptor fd, HostClock &clock)
    : fd_(fd), clock_(clock), lastAckNs_(clock.nowNs()), hostAliveNs_(clock.nowNs()) {
  if (fd_ < 0) {
    open_ = false;
    closed_ = true;
    return;
  }
  if (clock_.stepped()) {
    clock_.drive(*this, true);
    return;
  }
  sequence_ = static_cast<uint16_t>(std::random_device{}());
  discardStaleInput();
  rxThread_ = std::thread(&Link::rxLoop, this);
}

Link::~Link() { close(); }

bool Link::connected() const { return open_ && !lost_; }

void Link::close() {
  std::scoped_lock lk(closeMtx_);
  if (closed_.exchange(true))
    return;
  clock_.drive(*this, false);
  open_ = false;
  if (!lost_) {
    std::scoped_lock wl(writeMtx_);
    if (!writeOffLocked())
      WARN("Serial disable command did not drain before the shutdown "
           "deadline");
  }
  terminating_ = true;
#ifdef _WIN32
  SerialCancel(fd_);
#endif
  if (rxThread_.joinable()) {
    if (rxThread_.get_id() == std::this_thread::get_id()) {
      ERROR("Controller link closed from its own receive thread");
      rxThread_.detach();
    } else {
      rxThread_.join();
    }
  }
  armed_ = false;
  {
    std::scoped_lock pl(probeMtx_);
    probe_ = nullptr;
  }
  failAll(Failure::Closed, "serial port closed");
  std::scoped_lock wl(writeMtx_);
  SerialClose(fd_);
}

// ---- requests ---------------------------------------------------------------

void Link::request(Method method, Property property, const void *payload,
                   size_t size, Completion done, Patience patience) {
  if (size > Packet::MAX_PAYLOAD)
    return done(failed(Failure::Malformed, "payload exceeds " +
                                               std::to_string(Packet::MAX_PAYLOAD) +
                                               " bytes"));
  const int64_t now = clock_.nowNs();
  const int64_t deadline =
      now + (patience == Patience::Motion ? motionDeadlineNs_.load() : PENDING_TTL_NS);
  Completion refused;
  Response failure;
  {
    std::scoped_lock wl(writeMtx_);
    if (!open_)
      return done(failed(Failure::Closed, "serial port closed"));
    uint16_t sequence = 0;
    {
      std::scoped_lock lk(pendingMtx_);
      for (uint32_t tries = 0; tries < 0xFFFF; tries++) {
        if (++sequence_ == 0)
          sequence_ = 1;
        if (!pending_.count(sequence_) && !retired_.count(sequence_)) {
          sequence = sequence_;
          break;
        }
      }
      if (sequence != 0) {
        const uint64_t order = property == Property::ENABLE ? 0 : ++order_;
        pending_.emplace(sequence, Pending{property, now, deadline, order,
                                           patience, std::move(done)});
        if (order)
          byOrder_.emplace(order, sequence);
        if (deadline < nextDeadlineNs_)
          nextDeadlineNs_ = deadline;
      }
    }
    if (sequence == 0)
      return done(failed(Failure::QueueFull,
                         "No free request sequence (65535 requests in flight or timed out)"));
    Protocol::RawPacket packet(method, property, sequence);
    packet.setData(payload, size);
    packet.finalize();
    VERBOSE("trace tx seq=%u %s bytes=%zu", sequence,
            label(method, property).c_str(), size);
    int error = 0;
    const auto result = tx_.encode(packet.bytes(), packet.size())
                            ? writeLocked(tx_.data(), tx_.size(), error)
                            : WriteResult::Error;
    if (result == WriteResult::Written || result == WriteResult::Queued) {
      txBytes_ += tx_.size();
      txPackets_++;
      return;
    }
    {
      std::scoped_lock lk(pendingMtx_);
      if (auto it = pending_.find(sequence); it != pending_.end()) {
        refused = std::move(it->second.done);
        byOrder_.erase(it->second.order);
        pending_.erase(it);
      }
    }
    switch (result) {
    case WriteResult::QueueFull:
      failure = failed(Failure::QueueFull,
                       "Failed to write to serial port: TX queue full (" +
                           std::to_string(tailBytes_.load()) + " bytes queued)");
      break;
    default:
      failure = failed(Failure::WriteError, "Failed to write to serial port: " +
                                                std::string(std::strerror(error)));
    }
  }
  if (refused)
    refused(std::move(failure));
}

template <typename Ack> static Completion typed(Done<Ack> done) {
  return [done = std::move(done)](Response &&response) {
    Result<Ack> result;
    if (response.ok()) {
      if (response.payload.size() == sizeof(Ack)) {
        std::memcpy(&result.ack, response.payload.data(), sizeof(Ack));
      } else {
        response.failure = Failure::Malformed;
        response.reason = "reply of " + std::to_string(response.payload.size()) +
                          " bytes, expected " + std::to_string(sizeof(Ack));
      }
    }
    result.response = std::move(response);
    done(std::move(result));
  };
}

template <typename Array, typename Head, typename Item>
static std::vector<uint8_t> arrayPayload(const Head &head, const Item *items) {
  if (head.count < Array::MIN_ITEMS || head.count > Array::MAX_ITEMS)
    throw std::invalid_argument(
        convert<std::string>(Array::PROPERTY) + " count must be " +
        std::to_string(Array::MIN_ITEMS) + ".." +
        std::to_string(Array::MAX_ITEMS));
  std::vector<uint8_t> bytes(Array::size(head.count));
  std::memcpy(bytes.data(), &head, sizeof(Head));
  if (head.count)
    std::memcpy(bytes.data() + sizeof(Head), items, head.count * sizeof(Item));
  return bytes;
}

void Link::segments(const Packet::SegmentsHeader &head,
                    const Packet::Segment *items,
                    Done<Packet::SegmentsAck> done) {
  const auto bytes = arrayPayload<Packet::Segments>(head, items);
  request(Method::SET, Property::SEGMENTS, bytes.data(), bytes.size(),
          typed(std::move(done)), Patience::Motion);
}

void Link::repeat(const Packet::Repeat &r, Done<Packet::SegmentsAck> done) {
  request(Method::SET, Property::REPEAT, &r, sizeof r, typed(std::move(done)),
          Patience::Motion);
}

void Link::triggers(const Packet::TriggersHeader &head,
                    const Packet::Trigger *items,
                    Done<Packet::TriggersAck> done) {
  const auto bytes = arrayPayload<Packet::Triggers>(head, items);
  request(Method::SET, Property::TRIGGERS, bytes.data(), bytes.size(),
          typed(std::move(done)), Patience::Motion);
}

void Link::halt(Done<Packet::HaltAck> done) {
  request(Method::SET, Property::HALT, nullptr, 0, typed(std::move(done)),
          Patience::Motion);
}

// ---- subscriptions ----------------------------------------------------------

Listeners<Packet::State>::Subscription
Link::onState(Listeners<Packet::State>::Handler handler) {
  return Listeners<Packet::State>::add(stateListeners_, std::move(handler));
}
Listeners<Packet::Exposure>::Subscription
Link::onExposure(Listeners<Packet::Exposure>::Handler handler) {
  return Listeners<Packet::Exposure>::add(exposureListeners_,
                                          std::move(handler));
}
Listeners<Packet::Fault>::Subscription
Link::onFault(Listeners<Packet::Fault>::Handler handler) {
  return Listeners<Packet::Fault>::add(faultListeners_, std::move(handler));
}
Listeners<std::string>::Subscription
Link::onLog(Listeners<std::string>::Handler handler) {
  return Listeners<std::string>::add(logListeners_, std::move(handler));
}
Listeners<std::string>::Subscription
Link::onClosed(Listeners<std::string>::Handler handler) {
  return Listeners<std::string>::add(closedListeners_, std::move(handler));
}

void Link::setHostProbe(std::function<void()> probe) {
  std::scoped_lock lk(probeMtx_);
  probe_ = std::move(probe);
}

void Link::hostAlive() { hostAliveNs_ = clock_.nowNs(); }

// ---- transmit ---------------------------------------------------------------

// The descriptor is non-blocking. A frame that cannot be written whole keeps
// its remainder in `tail_`, and every later write flushes the tail first, so
// frames never interleave. The receive thread drains the tail on POLLOUT.
Link::WriteResult Link::writeLocked(const uint8_t *data, size_t size,
                                    int &error) {
  auto enqueue = [&](size_t from) {
    tail_.insert(tail_.end(), data + from, data + size);
    tailBytes_ = tail_.size() - tailHead_;
    return WriteResult::Queued;
  };
  if (!flushTailLocked()) {
    txSoftFail_++;
    if (tailHardError_)
      return WriteResult::Error;
    if ((tail_.size() - tailHead_) + size > TAIL_CAP)
      return WriteResult::QueueFull;
    return enqueue(0);
  }
  const std::ptrdiff_t n = SerialWrite(fd_, data, size);
  if (n == static_cast<std::ptrdiff_t>(size))
    return WriteResult::Written;
  txSoftFail_++;
  if (n > 0)
    return enqueue(static_cast<size_t>(n));
  error = errno;
  if (n == 0 || transient(error))
    return enqueue(0);
  return WriteResult::Error;
}

bool Link::flushTailLocked() {
#ifdef _WIN32
  SerialProgress(fd_);
#endif
  while (tailHead_ < tail_.size()) {
    const std::ptrdiff_t n =
        SerialWrite(fd_, tail_.data() + tailHead_, tail_.size() - tailHead_);
    if (n <= 0) {
      tailHardError_ = n < 0 && !transient(errno);
      tailBytes_ = tail_.size() - tailHead_;
      return false;
    }
    tailHead_ += static_cast<size_t>(n);
  }
  tail_.clear();
  tailHead_ = 0;
  tailHardError_ = false;
  tailBytes_ = 0;
  return true;
}

void Link::drainTail() {
  std::scoped_lock lk(writeMtx_);
  if (open_)
    flushTailLocked();
}

// Finishes or abandons the queued tail, then writes `packet` and drains, all
// within bounded deadlines. An abandoned partial frame is terminated first so
// `packet` decodes on its own.
bool Link::writeFinalLocked(Protocol::RawPacket &packet) {
  constexpr int64_t MS = 1'000'000;
  const int64_t flushDeadline = clock_.nowNs() + 50 * MS;
  while (!flushTailLocked() && !tailHardError_ && clock_.nowNs() < flushDeadline)
    clock_.sleep(MS);
  std::vector<uint8_t> frame;
  if (tailHead_ < tail_.size())
    frame.push_back(0);
  packet.finalize();
  if (!tx_.encode(packet.bytes(), packet.size()))
    return false;
  frame.insert(frame.end(), tx_.data(), tx_.data() + tx_.size());
  const int64_t deadline = clock_.nowNs() + 100 * MS;
  size_t written = 0;
  do {
    const std::ptrdiff_t n =
        SerialWrite(fd_, frame.data() + written, frame.size() - written);
    if (n > 0) {
      written += static_cast<size_t>(n);
      continue;
    }
    if (n < 0 && !transient(errno))
      return false;
    clock_.sleep(MS);
  } while (written < frame.size() && clock_.nowNs() < deadline);
  return written == frame.size() && SerialDrain(fd_, 50);
}

bool Link::writeOffLocked() {
  Packet::Enable off{};
  off.enable = 0;
  off.profile = static_cast<uint8_t>(Packet::Profile::Baseline);
  Protocol::RawPacket packet(Method::SET, Property::ENABLE, 0);
  packet.setPayload(off);
  return writeFinalLocked(packet);
}

int Link::readOutq() {
  std::scoped_lock lk(writeMtx_);
  if (!open_)
    return 0;
  int queued = -1;
#ifdef _WIN32
  queued = SerialOutq(fd_);
#elif defined(TIOCOUTQ)
  if (::ioctl(fd_, TIOCOUTQ, &queued) != 0)
    queued = -1;
#endif
  if (queued < 0) {
    outqSupported_ = false;
    return 0;
  }
  uint32_t high = outqHighWater_.load(std::memory_order_relaxed);
  while (uint32_t(queued) > high &&
         !outqHighWater_.compare_exchange_weak(high, uint32_t(queued)))
    ;
  return queued;
}

// ---- receive ----------------------------------------------------------------

static constexpr int RX_POLL_TIMEOUT_MS = 50;

int Link::pollTimeoutMs(int64_t now) const {
  const int64_t until = nextDeadlineNs_ - now;
  if (until >= int64_t(RX_POLL_TIMEOUT_MS) * 1'000'000)
    return RX_POLL_TIMEOUT_MS;
  return until <= 0 ? 0 : int(until / 1'000'000) + 1;
}

void Link::discardStaleInput() {
  std::array<uint8_t, 4096> bytes;
  for (const int64_t deadline = clock_.nowNs() + OPEN_DRAIN_NS;
       clock_.nowNs() < deadline;) {
#ifdef _WIN32
    const auto count =
        SerialRead(fd_, bytes.data(), bytes.size(), OPEN_QUIET_MS);
#else
    pollfd pfd{fd_, POLLIN, 0};
    if (::poll(&pfd, 1, OPEN_QUIET_MS) <= 0 || !(pfd.revents & POLLIN))
      return;
    const auto count = ::read(fd_, bytes.data(), bytes.size());
#endif
    if (count <= 0)
      return;
    rxBytes_ += static_cast<uint64_t>(count);
  }
}

void Link::rxLoop() {
  set_thread_name("controller-rx");
  // Replies and the queued tail of writes pace the motion planner, which
  // runs user-interactive.
#if defined(__APPLE__)
  pthread_set_qos_class_self_np(QOS_CLASS_USER_INTERACTIVE, 0);
#endif
  while (receive(pollTimeoutMs(clock_.nowNs())))
    ;
}

bool Link::receive(int waitMs) {
  if (terminating_ || lost_)
    return false;
  const auto lost = [this](const std::string &reason) {
    hangUp(reason);
    return false;
  };
  std::array<uint8_t, 4096> bytes;
#ifdef _WIN32
  drainTail();
  const auto count = SerialRead(fd_, bytes.data(), bytes.size(), waitMs);
  if (terminating_)
    return false;
  tick(count <= 0);
  if (lost_)
    return false;
#else
  const bool wantOut = tailBytes_.load() > 0;
  pollfd pfd{fd_, static_cast<short>(POLLIN | (wantOut ? POLLOUT : 0)), 0};
  const int ready = ::poll(&pfd, 1, waitMs);
  if (terminating_)
    return false;
  tick(ready == 0 || !(pfd.revents & POLLIN));
  if (lost_)
    return false;
  if (ready == 0)
    return true;
  if (ready < 0)
    return errno == EINTR || lost(std::strerror(errno));
  if (pfd.revents & POLLNVAL)
    return lost("serial descriptor invalid");
  if (pfd.revents & POLLOUT)
    drainTail();
  if (!(pfd.revents & (POLLIN | POLLERR | POLLHUP)))
    return true;
  const auto count = ::read(fd_, bytes.data(), bytes.size());
#endif
  if (count < 0)
    return transient(errno) || lost(std::strerror(errno));
  if (count == 0) {
#ifndef _WIN32
    if (pfd.revents & (POLLHUP | POLLERR))
      return lost("device hung up");
#endif
    return true;
  }
  rxBytes_ += static_cast<uint64_t>(count);
  readSize_ = static_cast<size_t>(count);
  const int64_t now = clock_.nowNs();
  readGapNs_ = now - std::exchange(readNs_, now);
  for (std::ptrdiff_t i = 0; i < count; i++) {
    const uint8_t byte = bytes[static_cast<size_t>(i)];
    if (rawSize_ < rawFrame_.size())
      rawFrame_[rawSize_] = byte;
    rawSize_++;
    const uint32_t discarded = rx_.discarded();
    if (rx_.recv(byte))
      handlePacket(Protocol::RawPacket(rx_.data(), rx_.len()));
    else if (rx_.discarded() != discarded)
      rejectFrame();
    if (byte == 0)
      rawSize_ = 0;
  }
  return true;
}

void Link::rejectFrame() {
  rxCorrupted_++;
  suspect(clock_.nowNs());
  if (rejectLogs_++ >= REJECT_LOGS_PER_SECOND)
    return;
  static constexpr char HEX[] = "0123456789abcdef";
  std::string hex;
  for (size_t i = 0; i < std::min(rawSize_, rawFrame_.size()); i++) {
    hex += HEX[rawFrame_[i] >> 4];
    hex += HEX[rawFrame_[i] & 15];
  }
  WARN("Bad rx data: corrupted packet, %zu bytes %s, in a read of %zu bytes "
       "%.3f ms after the one before",
       rawSize_, hex.c_str(), readSize_, double(readGapNs_) / 1e6);
}

void Link::handlePacket(const Protocol::RawPacket &packet) {
  const auto header = packet.validate();
  if (header == Protocol::INVALID)
    return rejectFrame();
  rxPackets_++;
  const auto method = Protocol::method(header);
  const auto property = Protocol::property(header);
  const auto sequence = packet.header().sequence;
  if (method == Method::SYN)
    return handlePush(property, packet);
  Pending entry;
  bool matched = false;
  Expired lost;
  if (sequence != 0 && (method == Method::ACK || method == Method::REJ)) {
    std::scoped_lock lk(pendingMtx_);
    if (auto it = pending_.find(sequence); it != pending_.end()) {
      entry = std::move(it->second);
      pending_.erase(it);
      matched = true;
      if (entry.order) {
        const int64_t now = clock_.nowNs();
        for (auto o = byOrder_.begin(); o != byOrder_.end() && o->first < entry.order;) {
          const auto earlier = pending_.find(o->second);
          o = byOrder_.erase(o);
          expire(earlier, Failure::Lost, "reply lost: a later request was answered first",
                 now, lost);
        }
        byOrder_.erase(entry.order);
      }
    } else {
      retired_.erase(sequence);
    }
  }
  for (auto &[earlier, response] : lost)
    earlier.done(std::move(response));
  VERBOSE("trace rx seq=%u %s matched=%d", unsigned(sequence),
          label(method, property).c_str(), matched ? 1 : 0);
  if (!matched) {
    staleReplies_++;
    return;
  }
  const int64_t now = clock_.nowNs();
  if (now - entry.sentNs <= LATE_NS)
    lateNs_ = 0;
  recordRtt(static_cast<double>(now - entry.sentNs) / 1e6);
  Response response;
  if (property != entry.property) {
    response = failed(Failure::Malformed,
                      "Unexpected response " + label(method, property));
  } else if (method == Method::ACK) {
    lastAckNs_ = now;
    observe(property, packet);
    response.payload.assign(packet.data(), packet.data() + packet.dataSize());
  } else if (packet.dataSize() < 1) {
    response = failed(Failure::Malformed, "Malformed controller rejection");
  } else {
    const auto *data = packet.data();
    response = failed(Failure::Rejected,
                      std::string(reinterpret_cast<const char *>(data + 1),
                                  packet.dataSize() - 1));
    response.status = static_cast<Protocol::Status>(data[0]);
  }
  entry.done(std::move(response));
}

void Link::observe(Property property, const Protocol::RawPacket &packet) {
  bool enabled;
  if (Packet::EnableReply reply; property == Property::ENABLE &&
                                 packet.payload(reply))
    enabled = reply.enabled != 0;
  else if (Packet::State state; property == Property::STATE &&
                                packet.payload(state))
    enabled = state.enabled != 0;
  else
    return;
  if (enabled && !armed_.exchange(true))
    hostAliveNs_ = clock_.nowNs();
  else if (!enabled)
    armed_ = false;
}

template <typename T>
static bool decodePush(const Protocol::RawPacket &packet, T &out) {
  if (packet.payload(out))
    return true;
  WARN("Malformed %s push: %zu bytes, expected %zu",
       convert<std::string>(T::PROPERTY).c_str(), packet.dataSize(),
       sizeof(T));
  return false;
}

bool Link::newer(const Packet::State &push) {
  if (statePushedUs_ && push.now <= *statePushedUs_) {
    stalePushes_++;
    return false;
  }
  statePushedUs_ = push.now;
  return true;
}

// Pushes of different kinds leave the controller out of time order.
bool Link::newer(const Packet::Fault &push) {
  const auto [last, first] = faultPushedUs_.try_emplace({push.kind, push.lane}, push.at);
  if (!first && push.at <= last->second) {
    stalePushes_++;
    return false;
  }
  last->second = push.at;
  return true;
}

void Link::handlePush(Property property, const Protocol::RawPacket &packet) {
  switch (property) {
  case Property::STATE: {
    Packet::State state;
    if (decodePush(packet, state) && newer(state)) {
      observe(property, packet);
      stateListeners_->emit(state);
    }
    return;
  }
  case Property::EXPOSURE: {
    Packet::Exposure exposure;
    if (decodePush(packet, exposure))
      exposureListeners_->emit(exposure);
    return;
  }
  case Property::FAULT: {
    Packet::Fault fault;
    if (decodePush(packet, fault) && newer(fault))
      faultListeners_->emit(fault);
    return;
  }
  case Property::LOG: {
    const std::string text(reinterpret_cast<const char *>(packet.data()),
                           packet.dataSize());
    __LOG__("%s", "PORT ", GREEN, "Device", text.c_str());
    logListeners_->emit(text);
    return;
  }
  default:
    VERBOSE("drop push SYN:%s (%zu bytes)",
            convert<std::string>(property).c_str(), packet.dataSize());
  }
}

void Link::tick(bool idle) {
  const int64_t now = clock_.nowNs();
  sweep(now, idle);
  watchLateness(now, idle);
  if (!armed_ || lost_)
    return;
  bool probed;
  {
    std::scoped_lock lk(probeMtx_);
    probed = static_cast<bool>(probe_);
    if (probed && now - lastProbeNs_ >= HOST_PROBE_NS) {
      lastProbeNs_ = now;
      probe_();
    }
  }
  const bool hostAlive = !probed || now - hostAliveNs_ <= HOST_STALE_NS;
  if (!hostAlive || now - lastAckNs_ < KEEP_ALIVE_NS)
    return;
  readState();
}

void Link::readState() {
  if (keepAliveInFlight_.exchange(true))
    return;
  keepAlives_++;
  request(Method::GET, Property::STATE, nullptr, 0,
          [this](Response &&) { keepAliveInFlight_ = false; });
}

void Link::watchLateness(int64_t now, bool idle) {
  if (!idle)
    return;
  const int64_t elapsed = std::min(now - std::exchange(lateCountedNs_, now),
                                   int64_t(2 * RX_POLL_TIMEOUT_MS) * 1'000'000);
  bool store = false;
  {
    std::scoped_lock lk(pendingMtx_);
    if (!lateNs_ && (byOrder_.empty() ||
                     now - pending_.at(byOrder_.begin()->second).sentNs <= LATE_NS)) {
      lateStore_ = false;
      return;
    }
    for (const auto &[_, entry] : pending_)
      store |= entry.property == Property::STORE;
  }
  lateNs_ += std::max<int64_t>(elapsed, 1);
  if (std::exchange(lateStore_, store) && !store)
    lateNs_ = 1;
  if (lateNs_ >= (store ? STORE_LIMIT_NS : LATE_LIMIT_NS)) {
    {
      std::scoped_lock wl(writeMtx_);
      writeOffLocked();
    }
    return hangUp(LATE_REASON);
  }
  if (now - lateProbedNs_ < LATE_NS)
    return;
  lateProbedNs_ = now;
  request(Method::GET, Property::STATE, nullptr, 0, [](Response &&) {});
}

// Removes `it` from the pending and order maps into `out` and keeps its
// sequence number out of use while a late reply may still come.
void Link::expire(std::map<uint16_t, Pending>::iterator it, Failure failure,
                  std::string reason, int64_t now, Expired &out) {
  if (it == pending_.end())
    return;
  if (failure == Failure::Lost)
    lostReplies_++;
  retired_[it->first] = now + RETIRED_TTL_NS;
  out.emplace_back(std::move(it->second), failed(failure, std::move(reason)));
  pending_.erase(it);
}

// A corrupted frame may have been the reply to any motion request waiting;
// each gets a few round trips more before it counts as lost.
void Link::suspect(int64_t now) {
  const int64_t by =
      now + std::max(MOTION_SUSPECT_FLOOR_NS, MOTION_SUSPECT_RTTS * rttP95Ns_.load());
  std::scoped_lock lk(pendingMtx_);
  for (auto &[_, entry] : pending_)
    if (entry.patience == Patience::Motion && entry.deadlineNs > by)
      entry.deadlineNs = by;
  if (by < nextDeadlineNs_)
    nextDeadlineNs_ = by;
}

// Deadlines expire only once every byte received so far has been handled, so
// a stall of this thread never fails a request whose reply already arrived.
void Link::sweep(int64_t now, bool idle) {
  Expired expired;
  if (idle && now >= nextDeadlineNs_) {
    std::scoped_lock lk(pendingMtx_);
    int64_t next = INT64_MAX;
    for (auto it = pending_.begin(); it != pending_.end();) {
      const auto current = it++;
      Pending &entry = current->second;
      if (now < entry.deadlineNs) {
        next = std::min(next, entry.deadlineNs);
        continue;
      }
      byOrder_.erase(entry.order);
      if (entry.patience == Patience::Motion) {
        lateNs_ = std::max<int64_t>(lateNs_, 1);
        expire(current, Failure::Lost, "reply lost: no reply within the motion deadline",
               now, expired);
      } else {
        WARN("Request seq=%u (%s) unanswered for 30 s", unsigned(current->first),
             convert<std::string>(entry.property).c_str());
        expire(current, Failure::Timeout, "Request timeout (no device response)", now,
               expired);
      }
    }
    nextDeadlineNs_ = next;
  }
  if (now - lastSweepNs_ >= 1'000'000'000) {
    lastSweepNs_ = now;
    rejectLogs_ = 0;
    {
      std::scoped_lock lk(pendingMtx_);
      for (auto it = retired_.begin(); it != retired_.end();)
        it = now > it->second ? retired_.erase(it) : std::next(it);
    }
    if (const uint64_t stale = staleReplies_; stale != staleReported_) {
      WARN("Discarded %llu replies that no request awaits",
           static_cast<unsigned long long>(stale - staleReported_));
      staleReported_ = stale;
    }
    if (const uint64_t stale = stalePushes_; stale != stalePushesReported_) {
      WARN("Discarded %llu repeated STATE or FAULT pushes",
           static_cast<unsigned long long>(stale - stalePushesReported_));
      stalePushesReported_ = stale;
    }
  }
  for (auto &[entry, response] : expired)
    entry.done(std::move(response));
}

void Link::hangUp(const std::string &reason) {
  lost_ = true;
  open_ = false;
  armed_ = false;
  WARN("Serial link lost: %s", reason.c_str());
  failAll(Failure::Closed, "serial port closed: " + reason);
  closedListeners_->emit(reason);
}

void Link::failAll(Failure failure, const std::string &reason) {
  std::map<uint16_t, Pending> abandoned;
  {
    std::scoped_lock lk(pendingMtx_);
    abandoned.swap(pending_);
    byOrder_.clear();
    nextDeadlineNs_ = INT64_MAX;
  }
  for (auto &[_, entry] : abandoned)
    entry.done(failed(failure, reason));
}

void Link::recordRtt(double ms) {
  std::scoped_lock lk(rttMtx_);
  rttRing_[rttHead_] = ms;
  rttHead_ = (rttHead_ + 1) % RTT_WINDOW;
  if (rttCount_ < RTT_WINDOW)
    rttCount_++;
  if (rttHead_ % RTT_REFRESH == 0 || rttCount_ < RTT_REFRESH) {
    std::vector<double> window(rttRing_, rttRing_ + rttCount_);
    const size_t at = std::min(window.size() - 1, window.size() * 95 / 100);
    std::nth_element(window.begin(), window.begin() + at, window.end());
    const auto p95 = int64_t(window[at] * 1e6);
    rttP95Ns_ = p95;
    motionDeadlineNs_ = std::clamp(MOTION_DEADLINE_RTTS * p95, MOTION_FLOOR_NS, MOTION_CAP_NS);
  }
  if (rttBaselineP50_ > 0)
    return;
  rttFirst_.push_back(ms);
  if (rttFirst_.size() < RTT_BASELINE_SAMPLES)
    return;
  std::nth_element(rttFirst_.begin(), rttFirst_.begin() + rttFirst_.size() / 2,
                   rttFirst_.end());
  rttBaselineP50_ = rttFirst_[rttFirst_.size() / 2];
  rttFirst_.clear();
  rttFirst_.shrink_to_fit();
}

Stats Link::stats() {
  Stats out;
  out.txBytes = txBytes_;
  out.rxBytes = rxBytes_;
  out.txPackets = txPackets_;
  out.rxPackets = rxPackets_;
  out.txSoftFail = txSoftFail_;
  out.outqBytes = static_cast<uint32_t>(readOutq());
  out.outqHighWater = outqHighWater_;
  out.outqSupported = outqSupported_;
  out.txQueuedBytes = tailBytes_;
  out.keepAlives = keepAlives_;
  out.staleReplies = staleReplies_;
  out.stalePushes = stalePushes_;
  out.rxCorrupted = rxCorrupted_;
  out.lostReplies = lostReplies_;
  out.motionDeadlineNs = motionDeadlineNs_;
  {
    std::scoped_lock lk(pendingMtx_);
    out.inFlight = static_cast<uint32_t>(pending_.size());
  }
  std::vector<double> window;
  {
    std::scoped_lock lk(rttMtx_);
    out.ackRttMs.count = rttCount_;
    out.ackRttMs.baselineP50 = rttBaselineP50_;
    window.assign(rttRing_, rttRing_ + rttCount_);
  }
  if (!window.empty()) {
    std::sort(window.begin(), window.end());
    out.ackRttMs.p50 = window[window.size() / 2];
    out.ackRttMs.p95 =
        window[std::min(window.size() - 1, window.size() * 95 / 100)];
    out.ackRttMs.max = window.back();
  }
  return out;
}

} // namespace Controller
