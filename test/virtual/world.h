// ------------------------------------------------------
// Copyright (c) 2026 Yuxuan Zhang, dev@z-yx.cc
// This source code is licensed under the MIT license.
// You may find the full license in project root directory.
// -------------------------------------------------------
//
// One virtual time for the host and the controller: the real firmware
// (setup(), loop(), the playback tick), the real serial link and the real
// motion stream stepped on one thread. Nothing sleeps and nothing reads a wall
// clock, so a scenario replays bit for bit.
// spec: docs/spec/orchestration/motion-stream.md#clock
#pragma once

#include <algorithm>
#include <cstdint>
#include <deque>
#include <functional>
#include <map>
#include <memory>
#include <optional>
#include <string>
#include <thread>
#include <vector>

#include <COBS/RX.h>
#include <Protocol/Packet.h>
#include <Protocol/Protocol.h>

#include "ControllerLink.h"
#include "HostClock.h"
#include "MotionStream.h"

namespace Virtual {

constexpr int64_t US = 1000, MS = 1'000'000, SEC = 1'000'000'000;
// The host's time when the controller has booted.
constexpr int64_t BOOT_NS = 1'000 * SEC;

// What becomes of one frame on the wire.
// Refuse: the controller never sees the request, and the host gets a REJ for it.
enum class Fate { Pass, Drop, Corrupt, Late, Refuse };

struct Frame {
  bool toController;
  int64_t atNs;
  Protocol::Method method;
  Protocol::Property property;
  uint16_t sequence;
  // What a SEGMENTS or REPEAT request queues.
  struct Segments {
    uint8_t lane;
    uint32_t first_seq, count;
  };
  std::optional<Segments> segments;
};

// Host time that passes without being asked for.
struct Costs {
  // Each clock read on the stream thread: its planning, spread over its reads.
  int64_t readNs = 2 * US;
  // Each job handed to another thread.
  int64_t jobNs = 5 * MS;
  // From input or a reply to the stream thread running.
  int64_t wakeNs = 20 * US;
  // Controller loop passes, the USB poll that hands it the host's bytes, and
  // the poll that hands the host its bytes.
  int64_t passNs = 20 * US, controllerPollNs = 1 * MS, hostPollNs = 50 * US;
  // How much faster than the host's the controller's clock runs.
  double driftPpm = 0;
};

class World final : public HostClock {
public:
  explicit World(Costs costs = {});
  ~World() override;

  // HostClock. A read on the stream thread costs `readNs`, during which the
  // controller and the link's receive thread go on; any other read is free.
  int64_t nowNs() override;
  void sleep(int64_t ns) override;
  void background(std::function<void()> job) override;
  bool stepped() const override { return true; }
  void drive(Controller::Link &link, bool on) override {
    if (on || reader_ == &link)
      reader_ = on ? &link : nullptr;
  }
  void drive(Motion::Stream &stream, bool on) override {
    if (on || cycler_ == &stream)
      cycler_ = on ? &stream : nullptr, cycleAt_ = now_;
  }

  // The time, at no cost.
  int64_t peekNs() const { return now_; }
  // The host's end of the wire, for a link opened on it.
  int hostEnd() const { return linkEnd_; }
  // An input was posted to the stream from outside: its thread wakes.
  void wake();
  // The host's other threads: run at each pass until they all wait, before any
  // time passes. They may read the clock, and never move it.
  std::function<void()> others;

  Controller::Link &link() { return *link_; }
  // The stream, about to be given an input: its thread wakes.
  Motion::Stream &stream();
  void start(Motion::Stream::Options options = {});
  // Closes the stream; the controller and the link go on.
  void close();

  void run(int64_t ns);
  void runUntil(int64_t atNs);
  // Runs `task` then, among the host's other threads: also while the stream
  // thread plans or stalls. It must not probe() the stream.
  void at(int64_t atNs, std::function<void()> task) { tasks_.emplace(atNs, std::move(task)); }
  // Runs until `done`, at most `limitNs`; whether it was.
  bool runUntil(const std::function<bool()> &done, int64_t limitNs);
  // From now on the link's reader and the stream wake only this often, as in a
  // process the system moved to its background class.
  void wakeEvery(int64_t readerNs, int64_t streamNs) { readerNs_ = readerNs, streamNs_ = streamNs; }
  // The controller, a process like fovea-fw-sim, is starved until it and its
  // clock are `ns` behind, and stays there.
  void fallBehind(int64_t ns) { behindNs_ = ns; }
  // The controller goes on alone: the host's threads are not scheduled.
  void stallHost(int64_t ns);
  // The controller's main loop stands still; its interrupts play and trigger on.
  void stallLoop(int64_t ns) { loopFrom_ = now_ + ns; }
  // The controller's processor stands still, its interrupts too, while its clock
  // runs on: what fell due meanwhile runs late.
  void stick(int64_t ns) { stuckUntil_ = now_ + ns; }
  // From now on the controller's clock runs this much faster than the host's.
  void skew(double ppm);
  // The controller's clock at a host time near now, µs.
  double controllerUs(int64_t hostNs) const;
  // Lets one pass go by, of the planning too; not while one goes by.
  bool pass();

  // The controller tells now of an underrun `agoUs` ago, as of a repeat it held back.
  void tellUnderrun(uint8_t lane, uint64_t agoUs);

  // The controller's lanes hold a pose with nothing queued.
  bool atRest() const;
  // The driver rail, and when it last dropped.
  bool rail() const { return rail_; }
  int64_t railDroppedNs() const { return railDroppedNs_; }

  // Asserts the strobe of a camera (0 C, 1 L, 2 R) from +rise to +fall µs
  // after each trigger, by up to ±jitter; one within the readout of the last
  // is ignored.
  struct Strobe {
    bool armed = false;
    uint32_t riseUs = 0, fallUs = 0, jitterUs = 0, readoutUs = 0;
    // Falls `riseUs` after the trigger does, not `fallUs` after it rose.
    bool whileTriggered = false;
    uint64_t busyUntilUs = 0;
  };
  Strobe strobes[3];

  std::function<Fate(const Frame &)> relay;
  // How long the wire holds a Late frame, and with it the replies (or pushes) behind it.
  int64_t lateNs = 0;
  // What a Refuse answers.
  Protocol::Status refusal = Protocol::Status::Slew;
  std::string refusalReason;
  // Whether the wire holds a frame for the host.
  bool holding() const { return std::any_of(toHost_.begin(), toHost_.end(), [&](const Write &w) { return w.atNs > now_; }); }
  // Told of each frame as it enters the wire.
  std::function<void(bool toController, const std::vector<uint8_t> &frame, Fate fate)> told;
  // Runs once at the next clock read off the stream thread: in the middle of
  // the search that makes it.
  std::function<void()> meanwhile;

  // Everything the link wrote and was handed, one frame a line, with its time.
  std::string wire;
  uint64_t frames[2] = {0, 0};
  void transmit(const uint8_t *data, size_t size);

private:
  struct Write {
    int64_t atNs;
    std::vector<uint8_t> bytes;
    // Sent by the controller of its own accord: no held reply holds it up.
    bool push = false;
  };
  struct Job {
    int64_t startNs, endNs;
    std::function<void()> run;
  };

  void advance(int64_t untilNs);
  void controllerPass(int64_t ns);
  void loopOnce(int64_t ns);
  void deliverToController();
  void collectFromController();
  void receive();
  void log(char direction, const std::vector<uint8_t> &frame);
  void refuse(const std::vector<uint8_t> &request);
  Fate judge(bool toController, const std::vector<uint8_t> &frame);
  Fate relayed(bool toController, const std::vector<uint8_t> &frame);
  void onTrigger(unsigned camera);
  void onRelease(unsigned camera);
  bool due() const { return std::any_of(toHost_.begin(), toHost_.end(), [&](const Write &w) { return w.atNs <= now_; }); }

  const Costs costs_;
  int64_t behindNs_ = 0, lagNs_ = 0;
  int64_t readerNs_ = 0, readerAt_ = 0, streamNs_ = 0;
  int64_t now_ = BOOT_NS;
  bool advancing_ = false, inCycle_ = false, posted_ = false, frozen_ = false;
  const Job *job_ = nullptr;
  bool jobRead_ = false;
  int64_t cycleAt_ = 0, idleAt_ = 0, rxOpenUntil_ = 0;
  int64_t controllerPollAt_ = 0, hostPollAt_ = 0;
  int controller_ = -1, host_ = -1, linkEnd_ = -1;
  std::deque<Write> toController_;
  std::vector<uint8_t> partial_;
  std::deque<Write> toHost_;
  std::vector<Job> jobs_;
  std::multimap<int64_t, std::function<void()>> tasks_;
  int64_t loopFrom_ = 0, stuckUntil_ = 0;
  // The controller's clock read `clockUs_` at `clockNs_`.
  uint64_t clockUs_ = 0;
  int64_t clockNs_ = BOOT_NS;
  double skewPpm_ = 0;
  const std::thread::id owner_ = std::this_thread::get_id();
  uint32_t jitterSeed_ = 42;
  bool rail_ = false;
  int64_t railDroppedNs_ = 0;
  Controller::Link *reader_ = nullptr;
  Motion::Stream *cycler_ = nullptr;
  Controller::Link::Ptr link_;
  Motion::Stream::Ptr stream_;
};

} // namespace Virtual
