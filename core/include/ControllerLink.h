// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
#pragma once

#include <array>
#include <atomic>
#include <cstddef>
#include <cstdint>
#include <functional>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#include <napi.h>

#include <COBS/RX.h>
#include <COBS/TX.h>
#include <Protocol/Packet.h>
#include <pointer.h>

#include "HostClock.h"
#include "Serial.h"

// The serial transport to one controller (protocol 4.5.0), usable from any
// thread. Spec: docs/spec/controller/serial-protocol.md
namespace Controller {

enum class Failure : uint8_t {
  None,
  Rejected,   // REJ: `status` and `reason` carry the controller's refusal
  Closed,     // the link closed or dropped before the reply
  Timeout,    // no reply within Link::PENDING_TTL_NS
  Lost,       // the reply will not come: a later request was answered first,
              // or a Patience::Motion request passed its deadline. Whether
              // the controller acted on the request is unknown.
  Malformed,  // the reply does not decode
  QueueFull,  // the transmit queue is past Link::TAIL_CAP
  WriteError, // the serial write failed
};

// How long a request may wait for its reply.
enum class Patience : uint8_t {
  Long,   // Link::PENDING_TTL_NS, then Timeout
  Motion, // a few round trips (Link::motionDeadlineNs()), then Lost
};

struct Response {
  Failure failure = Failure::None;
  Protocol::Status status = Protocol::Status::Ok;
  std::string reason;
  std::vector<uint8_t> payload; // ACK payload

  bool ok() const { return failure == Failure::None; }
};

template <typename Ack> struct Result {
  Response response;
  Ack ack{};

  bool ok() const { return response.ok(); }
};

// Runs exactly once per request.
using Completion = std::function<void(Response &&)>;
template <typename Ack> using Done = std::function<void(Result<Ack> &&)>;

struct Stats {
  uint64_t txBytes = 0, rxBytes = 0, txPackets = 0, rxPackets = 0;
  uint64_t txSoftFail = 0;
  uint32_t outqBytes = 0, outqHighWater = 0;
  bool outqSupported = true;
  uint32_t inFlight = 0;
  uint64_t txQueuedBytes = 0;
  uint64_t keepAlives = 0;
  uint64_t staleReplies = 0;
  uint64_t stalePushes = 0;
  uint64_t rxCorrupted = 0;
  uint64_t lostReplies = 0;
  int64_t motionDeadlineNs = 0;
  struct {
    double p50 = 0, p95 = 0, max = 0, baselineP50 = 0;
    uint64_t count = 0;
  } ackRttMs;
};

// Handlers subscribed to one kind of event. After `Subscription::cancel`
// returns, its handler is not running and never runs again.
template <typename Event> class Listeners {
public:
  using Handler = std::function<void(const Event &)>;

  class Subscription {
  public:
    Subscription() = default;
    Subscription(std::weak_ptr<Listeners> owner, uint64_t id)
        : owner_(std::move(owner)), id_(id) {}
    Subscription(Subscription &&other) noexcept { *this = std::move(other); }
    Subscription &operator=(Subscription &&other) noexcept {
      if (this != &other) {
        cancel();
        owner_ = std::move(other.owner_);
        id_ = std::exchange(other.id_, 0);
      }
      return *this;
    }
    Subscription(const Subscription &) = delete;
    Subscription &operator=(const Subscription &) = delete;
    ~Subscription() { cancel(); }

    void cancel() {
      if (auto owner = owner_.lock(); owner && id_)
        owner->remove(id_);
      owner_.reset();
      id_ = 0;
    }

  private:
    std::weak_ptr<Listeners> owner_;
    uint64_t id_ = 0;
  };

  static Subscription add(const std::shared_ptr<Listeners> &self,
                          Handler handler) {
    std::scoped_lock lk(self->mtx_);
    const auto id = ++self->next_;
    self->handlers_.emplace(id, std::make_shared<Handler>(std::move(handler)));
    return {self, id};
  }

  void emit(const Event &event) {
    std::scoped_lock lk(mtx_);
    std::vector<std::pair<uint64_t, std::shared_ptr<Handler>>> snapshot(
        handlers_.begin(), handlers_.end());
    for (const auto &[id, handler] : snapshot)
      if (handlers_.count(id))
        (*handler)(event);
  }

private:
  void remove(uint64_t id) {
    std::scoped_lock lk(mtx_);
    handlers_.erase(id);
  }

  std::recursive_mutex mtx_;
  uint64_t next_ = 0;
  std::map<uint64_t, std::shared_ptr<Handler>> handlers_;
};

/**
 * One open serial link. Requests may be issued from any thread and any
 * number may be in flight; replies are matched by sequence number.
 *
 * Opening discards whatever the line still delivers from an earlier session
 * until it stays quiet for OPEN_QUIET_MS (at most OPEN_DRAIN_NS). Sequence
 * numbers start at a random point, so an earlier session's late replies do
 * not line up with this one's requests. A request that timed out keeps its
 * sequence number out of use for RETIRED_TTL_NS, so its late reply is
 * discarded instead of answering a newer request. Replies nothing awaits are
 * counted in `Stats::staleReplies` and dropped.
 *
 * A STATE push no newer than the last one, or a FAULT push no newer than the
 * last of its kind and lane, repeats old bytes: it is counted in
 * `Stats::stalePushes` and reaches no listener.
 *
 * Lost replies: the controller answers in request order, ENABLE excepted
 * (it answers once the power sequence ends). A reply therefore proves every
 * earlier request still waiting lost, and those fail with Lost at once.
 * Patience::Motion requests also fail with Lost past their deadline, which
 * a corrupted frame shortens to MOTION_SUSPECT_RTTS round trips.
 *
 * Late controller: once a request is unanswered for LATE_NS (a motion request
 * past its deadline), the link reads STATE every LATE_NS, whatever is pending.
 * When no request is answered within LATE_NS for LATE_LIMIT_NS (STORE_LIMIT_NS
 * while a STORE is pending), it disables the controller and drops as if
 * unplugged, with the reason LATE_REASON. Time this host was stalled does not
 * count.
 *
 * Threading:
 *  - Completions and push handlers run on the link's receive thread, except
 *    that a request failing before it reaches the wire completes on the
 *    calling thread, and `close()` completes the requests still pending on the
 *    thread that calls it. They must not block. They may issue requests.
 *  - A completion or handler may cancel subscriptions, but must not call
 *    `close()`.
 *  - Captures of a completion stay alive until it ran; hold weak references
 *    to anything that may die first.
 *
 * Lease: every acknowledged request renews the controller's lease. While the
 * controller is enabled and nothing was acknowledged for KEEP_ALIVE_NS, the
 * receive thread reads STATE, provided the host probe confirmed the host
 * alive within HOST_STALE_NS.
 */
class Link : public Shared<Link> {
public:
  static constexpr int64_t KEEP_ALIVE_NS =
      int64_t(Protocol::Limits::LEASE_US) * 1000 / 4;
  static constexpr int64_t HOST_PROBE_NS = KEEP_ALIVE_NS / 3;
  static constexpr int64_t HOST_STALE_NS =
      int64_t(Protocol::Limits::LEASE_US) * 1000 / 2;
  static constexpr int64_t PENDING_TTL_NS = 30'000'000'000;
  static constexpr int64_t RETIRED_TTL_NS = PENDING_TTL_NS;
  static constexpr size_t TAIL_CAP = 256 * 1024;
  static constexpr int OPEN_QUIET_MS = 20;
  static constexpr int64_t OPEN_DRAIN_NS = 250'000'000;
  static constexpr int64_t MOTION_FLOOR_NS = 50'000'000;
  static constexpr int64_t MOTION_CAP_NS = 250'000'000;
  static constexpr int MOTION_DEADLINE_RTTS = 16;
  static constexpr int64_t MOTION_SUSPECT_FLOOR_NS = 10'000'000;
  static constexpr int MOTION_SUSPECT_RTTS = 4;
  static constexpr int64_t LATE_NS = 250'000'000;
  static constexpr int64_t LATE_LIMIT_NS = 1'000'000'000;
  static constexpr int64_t STORE_LIMIT_NS = 5'000'000'000;
  static constexpr uint32_t REJECT_LOGS_PER_SECOND = 8;

  explicit Link(SerialDescriptor fd, HostClock &clock = HostClock::steady());
  ~Link();
  Link(const Link &) = delete;
  Link &operator=(const Link &) = delete;

  bool connected() const;
  static constexpr const char *LATE_REASON = "the controller answers late or not at all";

  // Writes a silent ENABLE off, stops the receive thread, fails pending
  // requests with Closed and closes the descriptor. Idempotent.
  void close();

  void request(Protocol::Method method, Protocol::Property property,
               const void *payload, size_t size, Completion done,
               Patience patience = Patience::Long);

  // Motion-path requests, Patience::Motion. `count` in the header gives the
  // number of items. A count outside MIN_ITEMS..MAX_ITEMS throws
  // std::invalid_argument and sends nothing. TRIGGERS with count 0 drops the
  // queued triggers from `first_id` on.
  void repeat(const Packet::Repeat &request, Done<Packet::SegmentsAck> done);
  void segments(const Packet::SegmentsHeader &head,
                const Packet::Segment *items, Done<Packet::SegmentsAck> done);
  void triggers(const Packet::TriggersHeader &head,
                const Packet::Trigger *items, Done<Packet::TriggersAck> done);
  void halt(Done<Packet::HaltAck> done);

  // Pushes (SYN). STATE is pushed on every autonomous disarm.
  [[nodiscard]] Listeners<Packet::State>::Subscription
  onState(Listeners<Packet::State>::Handler handler);
  [[nodiscard]] Listeners<Packet::Exposure>::Subscription
  onExposure(Listeners<Packet::Exposure>::Handler handler);
  [[nodiscard]] Listeners<Packet::Fault>::Subscription
  onFault(Listeners<Packet::Fault>::Handler handler);
  [[nodiscard]] Listeners<std::string>::Subscription
  onLog(Listeners<std::string>::Handler handler);
  // The link dropped under us; never after close().
  [[nodiscard]] Listeners<std::string>::Subscription
  onClosed(Listeners<std::string>::Handler handler);

  // Called on the receive thread every HOST_PROBE_NS while the controller is
  // enabled; it must arrange for hostAlive() to be called if the host is
  // responsive. Without a probe the host counts as always alive.
  void setHostProbe(std::function<void()> probe);
  void hostAlive();

  Stats stats();

  // MOTION_DEADLINE_RTTS times the p95 round trip, within MOTION_FLOOR_NS
  // and MOTION_CAP_NS.
  int64_t motionDeadlineNs() const { return motionDeadlineNs_; }

  HostClock &clock() const { return clock_; }

  // One round of the receive thread: waits up to `waitMs` for input or for
  // room to write, handles what came, then expires overdue requests. False
  // once the link is closed or lost. Called by the clock's owner when the
  // clock is stepped, else by the link's own thread.
  bool receive(int waitMs);

private:
  struct Pending {
    Protocol::Property property = Protocol::Property::NONE;
    int64_t sentNs = 0;
    int64_t deadlineNs = 0;
    uint64_t order = 0; // wire order; 0 for a reply that may come out of order
    Patience patience = Patience::Long;
    Completion done;
  };
  using Expired = std::vector<std::pair<Pending, Response>>;

  enum class WriteResult { Written, Queued, QueueFull, Error };

  WriteResult writeLocked(const uint8_t *data, size_t size, int &error);
  bool flushTailLocked();
  void drainTail();
  bool writeFinalLocked(Protocol::RawPacket &packet);
  int readOutq();

  void discardStaleInput();
  void rxLoop();
  void rejectFrame();
  void handlePacket(const Protocol::RawPacket &packet);
  void handlePush(Protocol::Property property,
                  const Protocol::RawPacket &packet);
  void observe(Protocol::Property property, const Protocol::RawPacket &packet);
  bool newer(const Packet::State &push);
  bool newer(const Packet::Fault &push);
  void tick(bool idle);
  void readState();
  void watchLateness(int64_t now, bool idle);
  bool writeOffLocked();
  void sweep(int64_t now, bool idle);
  void expire(std::map<uint16_t, Pending>::iterator it, Failure failure,
              std::string reason, int64_t now, Expired &out);
  void suspect(int64_t now);
  int pollTimeoutMs(int64_t now) const;
  void hangUp(const std::string &reason);
  void failAll(Failure failure, const std::string &reason);
  void recordRtt(double ms);

  const SerialDescriptor fd_;
  HostClock &clock_;
  std::atomic<bool> open_{true};
  std::atomic<bool> lost_{false};
  std::atomic<bool> terminating_{false};
  std::atomic<bool> closed_{false};
  std::mutex closeMtx_;

  std::mutex writeMtx_;
  COBS::TX tx_;
  std::vector<uint8_t> tail_;
  size_t tailHead_ = 0;
  bool tailHardError_ = false;
  std::atomic<size_t> tailBytes_{0};

  std::mutex pendingMtx_;
  std::map<uint16_t, Pending> pending_;
  std::map<uint16_t, int64_t> retired_; // sequence -> expiry
  std::map<uint64_t, uint16_t> byOrder_; // in-order requests: order -> sequence
  uint64_t order_ = 0;
  uint16_t sequence_ = 0;
  std::atomic<int64_t> nextDeadlineNs_{INT64_MAX};

  std::atomic<uint64_t> txBytes_{0}, txPackets_{0}, rxBytes_{0},
      rxPackets_{0}, txSoftFail_{0}, keepAlives_{0},
      staleReplies_{0}, stalePushes_{0}, rxCorrupted_{0}, lostReplies_{0};
  std::atomic<int64_t> motionDeadlineNs_{MOTION_FLOOR_NS};
  std::atomic<int64_t> rttP95Ns_{0};
  uint64_t staleReported_ = 0, stalePushesReported_ = 0;
  // Controller time of the last STATE push and of the last FAULT push of each
  // kind and lane; the receive thread's alone.
  std::optional<uint64_t> statePushedUs_;
  std::map<std::pair<uint8_t, uint8_t>, uint64_t> faultPushedUs_;
  std::atomic<uint32_t> outqHighWater_{0};
  std::atomic<bool> outqSupported_{true};

  static constexpr size_t RTT_WINDOW = 128;
  static constexpr size_t RTT_REFRESH = 16;
  static constexpr size_t RTT_BASELINE_SAMPLES = 8;
  std::mutex rttMtx_;
  double rttRing_[RTT_WINDOW] = {};
  size_t rttHead_ = 0, rttCount_ = 0;
  double rttBaselineP50_ = 0;
  std::vector<double> rttFirst_;

  std::atomic<bool> armed_{false};
  std::atomic<bool> keepAliveInFlight_{false};
  std::atomic<int64_t> lastAckNs_;
  std::atomic<int64_t> hostAliveNs_;
  int64_t lastProbeNs_ = 0;
  // How long nothing was answered in time, and when that was last counted.
  int64_t lateNs_ = 0, lateCountedNs_ = 0;
  int64_t lateProbedNs_ = 0;
  bool lateStore_ = false;
  int64_t lastSweepNs_ = 0;
  std::mutex probeMtx_;
  std::function<void()> probe_;

  const std::shared_ptr<Listeners<Packet::State>> stateListeners_ =
      std::make_shared<Listeners<Packet::State>>();
  const std::shared_ptr<Listeners<Packet::Exposure>> exposureListeners_ =
      std::make_shared<Listeners<Packet::Exposure>>();
  const std::shared_ptr<Listeners<Packet::Fault>> faultListeners_ =
      std::make_shared<Listeners<Packet::Fault>>();
  const std::shared_ptr<Listeners<std::string>> logListeners_ =
      std::make_shared<Listeners<std::string>>();
  const std::shared_ptr<Listeners<std::string>> closedListeners_ =
      std::make_shared<Listeners<std::string>>();

  COBS::RX rx_;
  // The frame being received as it came, and the read that brought its end.
  std::array<uint8_t, 256> rawFrame_;
  size_t rawSize_ = 0, readSize_ = 0;
  int64_t readNs_ = 0, readGapNs_ = 0;
  uint32_t rejectLogs_ = 0;
  std::thread rxThread_;
};

// The link of a JS `Device`, or null when `device` is not an open Device.
Link::Ptr linkOf(const Napi::Value &device);

} // namespace Controller
